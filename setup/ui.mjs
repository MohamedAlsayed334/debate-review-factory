import readline from 'node:readline';
import readlinePromises from 'node:readline/promises';

const ESC = '\x1b[';
const HIDE_CURSOR = `${ESC}?25l`;
const SHOW_CURSOR = `${ESC}?25h`;
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const CYAN = '\x1b[36m';
const GREEN = '\x1b[32m';
const RESET = '\x1b[0m';
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

function isInteractiveTty() {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/** Strip ANSI escape sequences to measure visible column width. */
export function visibleLength(text) {
  return String(text).replace(ANSI_RE, '').length;
}

/**
 * Truncate a single line (preserving ANSI reset) so it fits within `maxCols` physical columns
 * and never wraps onto a second terminal row.
 */
export function fitLine(line, maxCols = process.stdout.columns || 80) {
  const limit = Math.max(20, maxCols - 1);
  if (visibleLength(line) <= limit) return line;

  let out = '';
  let vis = 0;
  let i = 0;
  let hasAnsi = false;
  while (i < line.length && vis < limit - 1) {
    if (line[i] === '\x1b') {
      const m = line.slice(i).match(/^\x1b\[[0-9;?]*[A-Za-z]/);
      if (m) {
        out += m[0];
        i += m[0].length;
        hasAnsi = true;
        continue;
      }
    }
    out += line[i];
    vis += 1;
    i += 1;
  }
  return `${out}…${hasAnsi ? RESET : ''}`;
}

/**
 * Compute visible slice window `[start, end)` around `cursor` for scrolling lists.
 */
export function computeWindow(total, cursor, pageSize = 12) {
  if (total <= pageSize) return { start: 0, end: total };
  const half = Math.floor(pageSize / 2);
  let start = Math.max(0, cursor - half);
  let end = start + pageSize;
  if (end > total) {
    end = total;
    start = Math.max(0, end - pageSize);
  }
  return { start, end };
}

/**
 * Filter `{ label, value }` options case-insensitively by `query`.
 */
export function filterOptions(options, query) {
  const q = query.trim().toLowerCase();
  if (!q) return options;
  const tokens = q.split(/\s+/).filter(Boolean);
  return options.filter((opt) => {
    const text = opt.label.toLowerCase();
    return tokens.every((tok) => text.includes(tok));
  });
}

function runRawMenu({ render, onKey }) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    readline.emitKeypressEvents(stdin);
    const prevRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdout.write(HIDE_CURSOR);

    let renderedLines = 0;
    let cleaned = false;

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      stdin.removeListener('keypress', handleKey);
      stdout.removeListener('resize', draw);
      process.removeListener('SIGTERM', onSigTerm);
      process.removeListener('exit', restoreCursor);
      if (stdin.isTTY) {
        try {
          stdin.setRawMode(Boolean(prevRaw));
        } catch {
          // ignore
        }
      }
      stdin.pause();
      stdout.write(SHOW_CURSOR);
    };

    const restoreCursor = () => {
      try {
        stdout.write(SHOW_CURSOR);
      } catch {
        // ignore
      }
    };

    const onSigTerm = () => {
      cleanup();
      reject(new Error('Aborted with SIGTERM'));
    };

    const clearRendered = () => {
      if (renderedLines > 0) {
        stdout.write(`\r${ESC}${renderedLines}A${ESC}0J`);
        renderedLines = 0;
      }
    };

    const draw = () => {
      try {
        clearRendered();
        const cols = stdout.columns || 80;
        const lines = render().map((l) => fitLine(l, cols));
        renderedLines = lines.length;
        stdout.write(`${lines.join('\n')}\n`);
      } catch (err) {
        cleanup();
        reject(err);
      }
    };

    const handleKey = (str, key = {}) => {
      if (key.ctrl && key.name === 'c') {
        cleanup();
        reject(new Error('Aborted with Ctrl+C'));
        return;
      }
      try {
        const result = onKey(str, key);
        if (result && result.done) {
          clearRendered();
          cleanup();
          resolve(result.value);
          return;
        }
        draw();
      } catch (err) {
        cleanup();
        reject(err);
      }
    };

    stdin.on('keypress', handleKey);
    stdout.on('resize', draw);
    process.once('SIGTERM', onSigTerm);
    process.once('exit', restoreCursor);
    draw();
  });
}

async function fallbackNumberedSelect({ title, options, initialIndex = 0 }) {
  const rl = readlinePromises.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log(`\n${title}`);
    for (let i = 0; i < options.length; i += 1) {
      console.log(`  ${i + 1}) ${options[i].label}`);
    }
    const safeDef = Math.max(0, Math.min(initialIndex, options.length - 1));
    while (true) {
      const raw = (await rl.question(`Select number [${safeDef + 1}]: `)).trim() || String(safeDef + 1);
      const idx = Number(raw) - 1;
      if (Number.isInteger(idx) && idx >= 0 && idx < options.length) {
        return options[idx].value;
      }
      console.log(`Please enter a number between 1 and ${options.length}.`);
    }
  } finally {
    rl.close();
  }
}

/**
 * Interactive single-select menu with arrow keys and optional live substring search.
 * Falls back to numbered selection when stdin/stdout is not a TTY.
 */
export async function selectOne({ title, options, initialIndex = 0, searchable = false, pageSize = 12 }) {
  if (options.length === 0) throw new Error(`No options available for: ${title}`);
  if (!isInteractiveTty()) {
    return fallbackNumberedSelect({ title, options, initialIndex });
  }

  let cursor = Math.max(0, Math.min(initialIndex, options.length - 1));
  let query = '';

  const getFiltered = () => (searchable ? filterOptions(options, query) : options);

  const selected = await runRawMenu({
    render() {
      const filtered = getFiltered();
      if (cursor >= filtered.length) cursor = Math.max(0, filtered.length - 1);
      const { start, end } = computeWindow(filtered.length, cursor, pageSize);
      const hint = searchable
        ? `${DIM}(type to filter, ↑/↓ move, Enter select)${RESET}`
        : `${DIM}(↑/↓ move, Enter select)${RESET}`;
      const lines = [`${BOLD}${title}${RESET} ${hint}`];
      if (searchable) {
        lines.push(`  ${CYAN}Filter:${RESET} ${query} ${DIM}(${filtered.length}/${options.length})${RESET}`);
      }
      if (filtered.length === 0) {
        lines.push(`  ${DIM}(no matches — press Backspace)${RESET}`);
      } else {
        if (start > 0) lines.push(`  ${DIM}... ${start} more above ...${RESET}`);
        for (let i = start; i < end; i += 1) {
          const active = i === cursor;
          const prefix = active ? `${CYAN}❯${RESET}` : ' ';
          const label = active ? `${BOLD}${filtered[i].label}${RESET}` : filtered[i].label;
          lines.push(`  ${prefix} ${label}`);
        }
        if (end < filtered.length) lines.push(`  ${DIM}... ${filtered.length - end} more below ...${RESET}`);
      }
      return lines;
    },
    onKey(str, key) {
      const filtered = getFiltered();
      if (key.name === 'up') {
        if (filtered.length > 0) cursor = (cursor - 1 + filtered.length) % filtered.length;
        return null;
      }
      if (key.name === 'down') {
        if (filtered.length > 0) cursor = (cursor + 1) % filtered.length;
        return null;
      }
      if (key.name === 'return' || key.name === 'enter') {
        if (filtered.length > 0) return { done: true, value: filtered[cursor].value };
        return null;
      }
      if (searchable) {
        if (key.name === 'backspace') {
          query = query.slice(0, -1);
          cursor = 0;
          return null;
        }
        if (str && !key.ctrl && !key.meta && /^[^\x00-\x1f\x7f]+$/.test(str)) {
          query += str;
          cursor = 0;
          return null;
        }
      } else {
        if (str === 'k' && filtered.length > 0) {
          cursor = (cursor - 1 + filtered.length) % filtered.length;
        } else if (str === 'j' && filtered.length > 0) {
          cursor = (cursor + 1) % filtered.length;
        }
      }
      return null;
    },
  });

  const chosen = options.find((o) => o.value === selected);
  console.log(`${BOLD}${title}:${RESET} ${GREEN}${chosen ? chosen.label : String(selected)}${RESET}`);
  return selected;
}

/**
 * Interactive multi-select checkbox menu (Space toggles, Enter confirms).
 * Falls back to comma-separated numbers when not a TTY.
 */
export async function selectMany({ title, options, initialSelected = [], minSelected = 1, pageSize = 12 }) {
  if (options.length === 0) throw new Error(`No options available for: ${title}`);
  const validValues = new Set(options.map((o) => o.value));
  const initialChecked = initialSelected.filter((v) => validValues.has(v));

  if (!isInteractiveTty()) {
    const rl = readlinePromises.createInterface({ input: process.stdin, output: process.stdout });
    try {
      console.log(`\n${title} (comma-separated numbers${minSelected === 0 ? ', or 0 for none' : ''})`);
      for (let i = 0; i < options.length; i += 1) {
        const mark = initialChecked.includes(options[i].value) ? '*' : ' ';
        console.log(`  ${i + 1}) [${mark}] ${options[i].label}`);
      }
      const defaultIdxs = initialChecked.map((v) => options.findIndex((o) => o.value === v) + 1).filter((n) => n > 0);
      const defPrompt = defaultIdxs.length > 0 ? defaultIdxs.join(',') : (minSelected === 0 ? '0' : '1');
      while (true) {
        const raw = (await rl.question(`Select numbers [${defPrompt}]: `)).trim() || defPrompt;
        if (minSelected === 0 && (raw === '0' || raw.toLowerCase() === 'none')) {
          return [];
        }
        const idxs = [...new Set(raw.split(',').map((s) => Number(s.trim()) - 1))];
        if (idxs.length >= minSelected && idxs.every((i) => Number.isInteger(i) && i >= 0 && i < options.length)) {
          return idxs.map((i) => options[i].value);
        }
        console.log(`Pick at least ${minSelected} valid number(s).`);
      }
    } finally {
      rl.close();
    }
  }

  let cursor = 0;
  const checked = new Set(initialChecked);
  let errorMsg = '';

  const picked = await runRawMenu({
    render() {
      const { start, end } = computeWindow(options.length, cursor, pageSize);
      const lines = [`${BOLD}${title}${RESET} ${DIM}(↑/↓ move, Space toggle, a all, Enter confirm)${RESET}`];
      if (start > 0) lines.push(`  ${DIM}... ${start} more above ...${RESET}`);
      for (let i = start; i < end; i += 1) {
        const opt = options[i];
        const active = i === cursor;
        const mark = checked.has(opt.value) ? `${GREEN}[x]${RESET}` : '[ ]';
        const pointer = active ? `${CYAN}❯${RESET}` : ' ';
        const label = active ? `${BOLD}${opt.label}${RESET}` : opt.label;
        lines.push(`  ${pointer} ${mark} ${label}`);
      }
      if (end < options.length) lines.push(`  ${DIM}... ${options.length - end} more below ...${RESET}`);
      if (errorMsg) lines.push(`  ${CYAN}${errorMsg}${RESET}`);
      return lines;
    },
    onKey(str, key) {
      errorMsg = '';
      if (key.name === 'up' || str === 'k') {
        cursor = (cursor - 1 + options.length) % options.length;
        return null;
      }
      if (key.name === 'down' || str === 'j') {
        cursor = (cursor + 1) % options.length;
        return null;
      }
      if (key.name === 'space') {
        const val = options[cursor].value;
        if (checked.has(val)) checked.delete(val);
        else checked.add(val);
        return null;
      }
      if (str === 'a') {
        if (checked.size === options.length) checked.clear();
        else for (const o of options) checked.add(o.value);
        return null;
      }
      if (key.name === 'return' || key.name === 'enter') {
        if (checked.size < minSelected) {
          errorMsg = `Select at least ${minSelected} item(s) with Space first.`;
          return null;
        }
        return { done: true, value: options.filter((o) => checked.has(o.value)).map((o) => o.value) };
      }
      return null;
    },
  });

  console.log(`${BOLD}${title}:${RESET} ${GREEN}${picked.length} selected${RESET}`);
  return picked;
}

/** Prompt for text input with optional default and validation function. */
export async function promptInput(promptText, defaultVal = '', validateFn = null) {
  const rl = readlinePromises.createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (true) {
      const suffix = defaultVal ? ` [${defaultVal}]` : '';
      const raw = (await rl.question(`${promptText}${suffix}: `)).trim();
      const val = raw || defaultVal;
      if (!validateFn) return val;
      const err = validateFn(val);
      if (!err) return val;
      console.log(`Invalid input: ${err}`);
    }
  } finally {
    rl.close();
  }
}

/** Prompt for yes/no confirmation. */
export async function promptYesNo(promptText, defaultYes = false) {
  const rl = readlinePromises.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const hint = defaultYes ? 'Y/n' : 'y/N';
    const raw = (await rl.question(`${promptText} [${hint}]: `)).trim().toLowerCase();
    if (!raw) return defaultYes;
    return raw === 'y' || raw === 'yes';
  } finally {
    rl.close();
  }
}
