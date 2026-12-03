import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import readlinePromises from 'node:readline/promises';

const ESC = '\x1b[';
const HIDE_CURSOR = `${ESC}?25l`;
const SHOW_CURSOR = `${ESC}?25h`;
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const CYAN = '\x1b[36m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const RED = '\x1b[31m';
const BLUE = '\x1b[34m';
const RESET = '\x1b[0m';
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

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

/** Shorten long filesystem paths for terminal display (`./...` or `~/...`). */
export function formatDisplayPath(filePath, cwd = process.cwd(), home = os.homedir()) {
  if (!filePath) return '';
  const abs = path.resolve(filePath);
  const relCwd = path.relative(path.resolve(cwd), abs);
  if (relCwd === '') return '.';
  if (!relCwd.startsWith('..') && !path.isAbsolute(relCwd)) {
    return `.${path.sep}${relCwd}`;
  }
  const relHome = path.relative(path.resolve(home), abs);
  if (relHome === '') return '~';
  if (!relHome.startsWith('..') && !path.isAbsolute(relHome)) {
    return `~${path.sep}${relHome}`;
  }
  return filePath;
}

function wrapLine(text, maxWidth) {
  const str = String(text);
  if (visibleLength(str) <= maxWidth) return [str];
  // Wrap plain or ANSI-prefixed text at word boundaries when possible, falling back to hard wrap.
  const stripped = str.replace(ANSI_RE, '');
  const prefixMatch = str.match(/^(?:\x1b\[[0-9;?]*[A-Za-z])+/);
  const suffixMatch = str.match(/(?:\x1b\[0m)+$/);
  const prefix = prefixMatch ? prefixMatch[0] : '';
  const suffix = suffixMatch && prefix ? suffixMatch[0] : '';
  const lines = [];
  let remaining = stripped;
  while (remaining.length > maxWidth) {
    let breakAt = remaining.lastIndexOf(' ', maxWidth);
    if (breakAt <= Math.floor(maxWidth * 0.4)) breakAt = maxWidth;
    lines.push(`${prefix}${remaining.slice(0, breakAt).trimEnd()}${suffix}`);
    remaining = remaining.slice(breakAt).trimStart();
  }
  if (remaining.length > 0 || lines.length === 0) {
    lines.push(`${prefix}${remaining}${suffix}`);
  }
  return lines;
}

/** Render a clean boxed summary card fitted to the terminal width (wrapping long rows instead of truncating). */
export function printBox({ title = '', rows = [] }) {
  const maxCols = Math.max(40, Math.min(110, (process.stdout.columns || 80) - 2));
  const desiredInner = Math.max(
    title ? visibleLength(title) + 4 : 36,
    ...rows.map((r) => visibleLength(r) + 2)
  );
  const innerWidth = Math.min(maxCols - 2, Math.max(36, desiredInner));
  const headerText = title ? `─ ${title} ` : '';
  const topBar = headerText.length < innerWidth
    ? `${headerText}${'─'.repeat(innerWidth - headerText.length)}`
    : '─'.repeat(innerWidth);
  console.log(`${BLUE}╭${topBar}╮${RESET}`);
  for (const row of rows) {
    const wrapped = wrapLine(row, innerWidth - 2);
    for (const part of wrapped) {
      const pad = ' '.repeat(Math.max(1, innerWidth - 1 - visibleLength(part)));
      console.log(`${BLUE}│${RESET} ${part}${pad}${BLUE}│${RESET}`);
    }
  }
  console.log(`${BLUE}╰${'─'.repeat(innerWidth)}╯${RESET}`);
}

/** Render a welcome header card for the interactive wizard. */
export function printHeader(title, subtitle = '') {
  const rows = subtitle ? [`${BOLD}${CYAN}${title}${RESET}`, `${DIM}${subtitle}${RESET}`] : [`${BOLD}${CYAN}${title}${RESET}`];
  printBox({ rows });
}

export function printSuccess(text) {
  console.log(`${GREEN}✓${RESET} ${text}`);
}

export function printWarn(text) {
  console.log(`${YELLOW}!${RESET} ${text}`);
}

export function printError(text) {
  console.error(`${RED}✗${RESET} ${text}`);
}

export function printInfo(text) {
  console.log(`${CYAN}→${RESET} ${text}`);
}

/**
 * Run an async task while displaying a braille loading spinner in interactive TTYs.
 * Falls back to single-line status messages when stdout is not a TTY.
 */
export async function withSpinner(message, fn, { successText = null, failText = null } = {}) {
  const stdout = process.stdout;
  if (!stdout.isTTY) {
    console.log(`→ ${message}...`);
    try {
      const result = await fn();
      const doneMsg = typeof successText === 'function' ? successText(result) : (successText || message);
      if (doneMsg) console.log(`✓ ${doneMsg}`);
      return result;
    } catch (err) {
      const errMsg = failText || `${message} failed`;
      console.log(`✗ ${errMsg}`);
      throw err;
    }
  }

  let frameIdx = 0;
  const cols = stdout.columns || 80;
  stdout.write(HIDE_CURSOR);
  const renderFrame = () => {
    const frame = SPINNER_FRAMES[frameIdx % SPINNER_FRAMES.length];
    frameIdx += 1;
    const line = fitLine(`${CYAN}${frame}${RESET} ${message}`, cols);
    stdout.write(`\r${ESC}2K${line}`);
  };

  renderFrame();
  const timer = setInterval(renderFrame, 80);

  try {
    const result = await fn();
    clearInterval(timer);
    stdout.write(`\r${ESC}2K${SHOW_CURSOR}`);
    const doneMsg = typeof successText === 'function' ? successText(result) : (successText || message);
    if (doneMsg) console.log(fitLine(`${GREEN}✓${RESET} ${doneMsg}`, cols));
    return result;
  } catch (err) {
    clearInterval(timer);
    stdout.write(`\r${ESC}2K${SHOW_CURSOR}`);
    const errMsg = failText || `${message} failed`;
    console.log(fitLine(`${RED}✗${RESET} ${errMsg}`, cols));
    throw err;
  }
}

/** Render a clean section banner for multi-step setup progress. */
export function printBanner(step, total, title) {
  const cols = Math.max(36, Math.min(76, (process.stdout.columns || 80) - 2));
  const label = step && total ? `[${step}/${total}] ${title}` : title;
  const innerWidth = Math.max(label.length + 2, cols - 2);
  const pad = ' '.repeat(Math.max(1, innerWidth - label.length - 1));
  const bar = '─'.repeat(innerWidth);
  console.log('');
  console.log(fitLine(`${BLUE}╭${bar}╮${RESET}`));
  console.log(fitLine(`${BLUE}│${RESET} ${BOLD}${label}${RESET}${pad}${BLUE}│${RESET}`));
  console.log(fitLine(`${BLUE}╰${bar}╯${RESET}`));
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
    console.log(`\n? ${title}`);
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
      const lines = [`${CYAN}?${RESET} ${BOLD}${title}${RESET}`];
      if (searchable) {
        const cursorBar = query ? `${query}` : `${DIM}type to filter...${RESET}`;
        lines.push(`  ${BLUE}Filter:${RESET} ${cursorBar}  ${DIM}(${filtered.length}/${options.length})${RESET}`);
      }
      if (filtered.length === 0) {
        lines.push(`  ${YELLOW}(no matches — press Backspace)${RESET}`);
      } else {
        if (start > 0) lines.push(`  ${DIM}  ↑ ${start} more above${RESET}`);
        for (let i = start; i < end; i += 1) {
          const active = i === cursor;
          const prefix = active ? `${CYAN}❯${RESET}` : ' ';
          const label = active ? `${CYAN}${BOLD}${filtered[i].label}${RESET}` : filtered[i].label;
          lines.push(`  ${prefix} ${label}`);
        }
        if (end < filtered.length) lines.push(`  ${DIM}  ↓ ${filtered.length - end} more below${RESET}`);
      }
      const footer = searchable
        ? '↑/↓ move · type to filter · Backspace clear · Enter select'
        : '↑/↓ move · Enter select';
      lines.push(`  ${DIM}${footer}${RESET}`);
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
      } else if (filtered.length > 0) {
        if (str === 'k') {
          cursor = (cursor - 1 + filtered.length) % filtered.length;
        } else if (str === 'j') {
          cursor = (cursor + 1) % filtered.length;
        }
      }
      return null;
    },
  });

  const chosen = options.find((o) => o.value === selected);
  console.log(`${GREEN}✓${RESET} ${BOLD}${title}:${RESET} ${CYAN}${chosen ? chosen.label : String(selected)}${RESET}`);
  return selected;
}

/**
 * Interactive multi-select checkbox menu (Space/Tab toggles, optional live search, Enter confirms).
 * Falls back to comma-separated numbers when not a TTY.
 */
export async function selectMany({
  title,
  options,
  initialSelected = [],
  minSelected = 1,
  searchable = false,
  pageSize = 12,
}) {
  if (options.length === 0) throw new Error(`No options available for: ${title}`);
  const validValues = new Set(options.map((o) => o.value));
  const initialChecked = initialSelected.filter((v) => validValues.has(v));

  if (!isInteractiveTty()) {
    const rl = readlinePromises.createInterface({ input: process.stdin, output: process.stdout });
    try {
      console.log(`\n? ${title} (comma-separated numbers${minSelected === 0 ? ', or 0 for none' : ''})`);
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
  let query = '';
  const checked = new Set(initialChecked);
  let errorMsg = '';

  const getFiltered = () => (searchable ? filterOptions(options, query) : options);

  const picked = await runRawMenu({
    render() {
      const filtered = getFiltered();
      if (cursor >= filtered.length) cursor = Math.max(0, filtered.length - 1);
      const { start, end } = computeWindow(filtered.length, cursor, pageSize);
      const lines = [`${CYAN}?${RESET} ${BOLD}${title}${RESET}`];
      if (searchable) {
        const cursorBar = query ? `${query}` : `${DIM}type to filter...${RESET}`;
        lines.push(`  ${BLUE}Filter:${RESET} ${cursorBar}  ${DIM}(${filtered.length}/${options.length})${RESET}`);
      }
      if (filtered.length === 0) {
        lines.push(`  ${YELLOW}(no matches — press Backspace)${RESET}`);
      } else {
        if (start > 0) lines.push(`  ${DIM}  ↑ ${start} more above${RESET}`);
        for (let i = start; i < end; i += 1) {
          const opt = filtered[i];
          const active = i === cursor;
          const isChecked = checked.has(opt.value);
          const mark = isChecked ? `${GREEN}[✓]${RESET}` : `${DIM}[ ]${RESET}`;
          const pointer = active ? `${CYAN}❯${RESET}` : ' ';
          const label = active ? `${CYAN}${BOLD}${opt.label}${RESET}` : opt.label;
          lines.push(`  ${pointer} ${mark} ${label}`);
        }
        if (end < filtered.length) lines.push(`  ${DIM}  ↓ ${filtered.length - end} more below${RESET}`);
      }
      const selectedLabels = options.filter((o) => checked.has(o.value)).map((o) => o.label);
      const summary = selectedLabels.length > 0 ? selectedLabels.join(', ') : 'none yet';
      lines.push(`  ${GREEN}Checked (${selectedLabels.length}):${RESET} ${summary}`);
      const footer = searchable
        ? '↑/↓ move · Space/Tab toggle · type to filter · Ctrl+A all · Enter confirm'
        : '↑/↓ move · Space/Tab toggle · a all · Enter confirm';
      lines.push(`  ${DIM}${footer}${RESET}`);
      if (errorMsg) lines.push(`  ${YELLOW}! ${errorMsg}${RESET}`);
      return lines;
    },
    onKey(str, key) {
      errorMsg = '';
      const filtered = getFiltered();
      if (key.name === 'up' || (!searchable && str === 'k')) {
        if (filtered.length > 0) cursor = (cursor - 1 + filtered.length) % filtered.length;
        return null;
      }
      if (key.name === 'down' || (!searchable && str === 'j')) {
        if (filtered.length > 0) cursor = (cursor + 1) % filtered.length;
        return null;
      }
      if (key.name === 'space' || key.name === 'tab') {
        if (filtered.length > 0) {
          const val = filtered[cursor].value;
          if (checked.has(val)) checked.delete(val);
          else checked.add(val);
        }
        return null;
      }
      if ((searchable && key.ctrl && key.name === 'a') || (!searchable && str === 'a')) {
        const allChecked = filtered.length > 0 && filtered.every((o) => checked.has(o.value));
        if (allChecked) {
          for (const o of filtered) checked.delete(o.value);
        } else {
          for (const o of filtered) checked.add(o.value);
        }
        return null;
      }
      if (key.name === 'return' || key.name === 'enter') {
        if (checked.size < minSelected) {
          errorMsg = `Press Space to check at least ${minSelected} item(s) first.`;
          return null;
        }
        return { done: true, value: options.filter((o) => checked.has(o.value)).map((o) => o.value) };
      }
      if (searchable) {
        if (key.name === 'backspace') {
          query = query.slice(0, -1);
          cursor = 0;
          return null;
        }
        if (str && !key.ctrl && !key.meta && /^[^\x00-\x20\x7f]+$/.test(str)) {
          query += str;
          cursor = 0;
          return null;
        }
      }
      return null;
    },
  });

  console.log(`${GREEN}✓${RESET} ${BOLD}${title}:${RESET} ${CYAN}${picked.length} selected${RESET}`);
  return picked;
}

/** Prompt for text input with optional default and validation function. */
export async function promptInput(promptText, defaultVal = '', validateFn = null) {
  const cleanPrompt = promptText.replace(/^\n+/, '');
  if (promptText.startsWith('\n')) console.log('');
  const rl = readlinePromises.createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (true) {
      const suffix = defaultVal ? ` ${DIM}[${defaultVal}]${RESET}` : '';
      const raw = (await rl.question(`${CYAN}?${RESET} ${BOLD}${cleanPrompt}${RESET}${suffix}: `)).trim();
      const val = raw || defaultVal;
      if (!validateFn) {
        if (process.stdout.isTTY) {
          process.stdout.write(`${ESC}1A\r${ESC}2K`);
          console.log(`${GREEN}✓${RESET} ${BOLD}${cleanPrompt}:${RESET} ${CYAN}${val || '(none)'}${RESET}`);
        }
        return val;
      }
      const err = validateFn(val);
      if (!err) {
        if (process.stdout.isTTY) {
          process.stdout.write(`${ESC}1A\r${ESC}2K`);
          console.log(`${GREEN}✓${RESET} ${BOLD}${cleanPrompt}:${RESET} ${CYAN}${val || '(none)'}${RESET}`);
        }
        return val;
      }
      console.log(`  ${YELLOW}! Invalid input: ${err}${RESET}`);
    }
  } finally {
    rl.close();
  }
}

/** Prompt for yes/no confirmation. */
export async function promptYesNo(promptText, defaultYes = false) {
  const cleanPrompt = promptText.replace(/^\n+/, '');
  if (promptText.startsWith('\n')) console.log('');
  const rl = readlinePromises.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const hint = defaultYes ? 'Y/n' : 'y/N';
    while (true) {
      const raw = (await rl.question(`${CYAN}?${RESET} ${BOLD}${cleanPrompt}${RESET} ${DIM}[${hint}]${RESET}: `)).trim().toLowerCase();
      let answer;
      if (!raw) answer = defaultYes;
      else if (raw === 'y' || raw === 'yes') answer = true;
      else if (raw === 'n' || raw === 'no') answer = false;
      else {
        console.log(`  ${YELLOW}! Please answer y or n.${RESET}`);
        continue;
      }
      if (process.stdout.isTTY) {
        process.stdout.write(`${ESC}1A\r${ESC}2K`);
        console.log(`${GREEN}✓${RESET} ${BOLD}${cleanPrompt}:${RESET} ${CYAN}${answer ? 'Yes' : 'No'}${RESET}`);
      }
      return answer;
    }
  } finally {
    rl.close();
  }
}
