import { readFile } from 'node:fs/promises';

function yamlError(line, message) {
  const err = new SyntaxError(`PLAN.md frontmatter error on line ${line}: ${message}`);
  err.line = line;
  return err;
}

function stripInlineComment(s) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && inDouble) { i++; continue; }
    if (c === '"' && !inSingle) inDouble = !inDouble;
    else if (c === "'" && !inDouble) inSingle = !inSingle;
    else if (c === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(s[i - 1]))) {
      return s.slice(0, i).trimEnd();
    }
  }
  return s.trimEnd();
}

function parseScalar(raw, line) {
  const value = raw.trim();
  if (value === '') throw yamlError(line, 'empty value is ambiguous; use null or ""');

  if (value.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(value)) {
      throw yamlError(line, 'unterminated single-quoted string');
    }
    return value.slice(1, -1).replace(/''/g, "'");
  }

  if (value.startsWith('"')) {
    const endQuote = value.lastIndexOf('"');
    if (endQuote === 0) throw yamlError(line, 'unterminated double-quoted string');
    const quoted = value.slice(0, endQuote + 1);
    const trailing = stripInlineComment(value.slice(endQuote + 1)).trim();
    if (trailing !== '') throw yamlError(line, 'trailing garbage after double-quoted string');
    try {
      return JSON.parse(quoted);
    } catch {
      throw yamlError(line, 'invalid double-quoted string');
    }
  }

  const plain = stripInlineComment(value);
  if (plain === '') throw yamlError(line, 'empty value is ambiguous; use null or ""');
  if (/^[\[{]/.test(plain) || /^(?:\||>)$/.test(plain)) {
    throw yamlError(line, 'nested YAML/collections are not supported (use flat key: value only)');
  }
  if (/^(?:true|false)$/.test(plain)) return plain === 'true';
  if (/^(?:null|~)$/i.test(plain)) return null;
  if (/^[+-]?(?:\d+\.\d+|\d+|\.\d+)(?:[eE][+-]?\d+)?$/.test(plain)) {
    return Number(plain);
  }
  return plain;
}

function parseFlatFrontmatter(block, startLine) {
  const out = {};
  const lines = block.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const lineNo = startLine + i;
    const raw = lines[i];
    if (/^\s*(?:#.*)?$/.test(raw)) continue;
    if (/^[ \t]+/.test(raw)) {
      throw yamlError(lineNo, 'nested YAML is not supported (keep keys at column 0)');
    }
    if (/^\s*-/.test(raw)) {
      throw yamlError(lineNo, 'YAML sequences are not supported in frontmatter');
    }
    const colon = raw.indexOf(':');
    if (colon <= 0) throw yamlError(lineNo, 'expected "key: value"');
    const key = raw.slice(0, colon).trim();
    const rest = raw.slice(colon + 1);
    if (!key) throw yamlError(lineNo, 'missing key before colon');
    if (Object.hasOwn(out, key)) {
      throw yamlError(lineNo, `duplicate key ${JSON.stringify(key)}`);
    }
    if (rest.trim() === '') {
      const next = lines[i + 1] ?? '';
      if (/^[ \t]+/.test(next)) {
        throw yamlError(lineNo, 'nested YAML is not supported (keep value on same line)');
      }
      throw yamlError(lineNo, 'empty value is ambiguous; use null or ""');
    }
    out[key] = parseScalar(rest, lineNo);
  }
  return out;
}

function splitFrontmatter(text) {
  if (!text.startsWith('---\n') && !text.startsWith('---\r') && text !== '---') {
    return { frontmatter: {}, body: text };
  }
  const lines = text.split('\n');
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)\s*$/.test(lines[i])) { end = i; break; }
  }
  if (end === -1) {
    throw yamlError(lines.length, 'missing closing frontmatter fence (---)');
  }
  const frontmatter = parseFlatFrontmatter(lines.slice(1, end).join('\n'), 2);
  return { frontmatter, body: lines.slice(end + 1).join('\n') };
}

const PHASE_HEADING = /^(#{2,3})\s+(?:Phase\s+)?([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:[—–\-:]\s*(.*))?$/;

function splitPhases(body) {
  const lines = body.split('\n');
  const phases = [];
  let current = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(PHASE_HEADING);
    if (!m) {
      const wrongDepth = line.match(/^(#{1}|#{4,6})\s+Phase\s+([A-Za-z0-9][A-Za-z0-9._-]*)\s*[—–\-:]/i);
      if (wrongDepth) {
        const err = new SyntaxError(
          `PLAN.md phase error on line ${i + 1}: unsupported heading level for ${JSON.stringify(line.trim())} (phase sections must use ## or ###)`,
        );
        err.line = i + 1;
        throw err;
      }
    }
    if (m) {
      if (current) phases.push(current);
      const label = m[2];
      const title = (m[3] || '').trim();
      const name = title ? `Phase ${label} — ${title}` : `Phase ${label}`;
      current = { name, label, title, lines: [] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) phases.push(current);
  return phases;
}

const GATE_HEADER = /^\s*(?:[-*]\s+)?(?:\*\*|__)?gate\s*(?:\*\*|__)?\s*:/i;
const GATE_TRANSITION_HEADER = /^\s*(?:[-*]\s+)?(?:\*\*|__)?gate\s+[A-Za-z0-9]+\s*(?:→|->|-->)\s*[A-Za-z0-9]+\s*(?:\*\*|__)?\s*:/i;
const FIELD_HEADER = /^\s*(?:[-*]\s+)?(?:\*\*|__)?(?:gate(?:\s+[A-Za-z0-9]+\s*(?:→|->|-->)\s*[A-Za-z0-9]+)?|verifier(?:\s*\(s\))?|deliverables?|ralph[- ]?able\??)\s*(?:\*\*|__)?\s*:/i;
const HEADING_OR_TABLE = /^(?:#{1,6}\s|\s*\|)/;

function stripMarkdown(s) {
  return s.replace(/\*\*/g, '').replace(/__/g, '').trim();
}

function extractGate(body) {
  const lines = body.split('\n');
  let startIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (GATE_TRANSITION_HEADER.test(lines[i])) continue;
    if (GATE_HEADER.test(lines[i])) { startIdx = i; break; }
  }
  if (startIdx === -1) return null;

  const first = lines[startIdx];
  const colonIdx = first.indexOf(':');
  const firstText = first.slice(colonIdx + 1).trim();
  const buf = [firstText];

  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') break;
    if (HEADING_OR_TABLE.test(line)) break;
    if (FIELD_HEADER.test(line)) break;
    buf.push(line.replace(/^\s+/, ' ').trimEnd());
  }

  const joined = buf.join(' ').replace(/\s+/g, ' ').trim();
  return stripMarkdown(joined) || null;
}

function extractDeliverables(body) {
  const lines = body.split('\n');
  const rows = [];
  let inTable = false;
  let headerSeen = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      const cells = trimmed.slice(1, -1).split('|').map(c => c.trim());
      if (!inTable) {
        inTable = true;
        headerSeen = false;
        continue;
      }
      if (!headerSeen && cells.every(c => /^:?-+:?$/.test(c))) {
        headerSeen = true;
        continue;
      }
      if (headerSeen && cells[0]) rows.push(cells[0].replace(/`/g, ''));
    } else if (inTable && trimmed === '') {
      inTable = false;
    }
  }
  if (rows.length) return rows;
  const bullets = [];
  for (const line of lines) {
    const m = line.match(/^\s*[-*]\s+(?!\*\*gate)(.+)$/i);
    if (m && !/^\s*[-*]\s+\*\*(?:gate|verifier)/i.test(line)) {
      bullets.push(m[1].replace(/\*\*/g, '').trim());
    }
  }
  return bullets.length ? bullets : null;
}

function extractVerifier(body) {
  const verifierLine = body.split('\n').find(l =>
    /^\s*(?:[-*]\s+)?(?:\*\*|__)?verifier(?:\s*\(s\))?\s*(?:\*\*|__)?\s*:/i.test(l),
  );
  if (!verifierLine) return null;
  const colonIdx = verifierLine.indexOf(':');
  return verifierLine.slice(colonIdx + 1).trim().replace(/[`*]/g, '') || null;
}

function extractRalphable(body) {
  if (/ralph[- ]?able\s*\?\s*:\s*(?:yes|true)/i.test(body)) return true;
  if (/ralph[- ]?able\s*\?\s*:\s*(?:no|false)/i.test(body)) return false;
  const lines = body.split('\n');
  for (const line of lines) {
    if (!line.includes('|')) continue;
    if (/\|\s*(?:yes|true)\s*\|/i.test(line) && /ralph/i.test(body)) return true;
  }
  if (/ralph[- ]?able/i.test(body) && /\byes\b/i.test(body)) return true;
  return null;
}

function parsePhase(section) {
  const rawMarkdown = section.lines.join('\n');
  try {
    return {
      name: section.name,
      gate: extractGate(rawMarkdown),
      deliverables: extractDeliverables(rawMarkdown),
      ralphable: extractRalphable(rawMarkdown),
      verifier: extractVerifier(rawMarkdown),
      raw_markdown: rawMarkdown,
    };
  } catch {
    return {
      name: section.name,
      gate: null,
      deliverables: null,
      ralphable: null,
      verifier: null,
      raw_markdown: rawMarkdown,
    };
  }
}

export function parsePlan(source) {
  const text = String(source).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (text.includes('\u0000')) {
    throw new SyntaxError('PLAN.md must be UTF-8; UTF-16 or binary input is not supported');
  }
  const { frontmatter, body } = splitFrontmatter(text);
  const sections = splitPhases(body);
  const phases = sections.map(parsePhase);
  return { frontmatter, phases };
}

export async function loadPlan(path) {
  const source = await readFile(path, 'utf8');
  return parsePlan(source);
}
