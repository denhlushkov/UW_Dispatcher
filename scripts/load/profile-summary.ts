/**
 * Summary of a V8 CPU profile (`node --cpu-prof`), used by `make profile` (lab 5): where the CPU
 * time went — our code, each npm package, Node internals, GC, idle — and the hottest functions
 * by self time. Usage: tsx scripts/load/profile-summary.ts reports/profile/api.cpuprofile
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

interface ProfileNode {
  id: number;
  callFrame: { functionName: string; url: string; lineNumber: number };
  hitCount?: number;
}

interface Profile {
  nodes: ProfileNode[];
  startTime: number;
  endTime: number;
  samples: number[];
}

function category(url: string, name: string): string {
  if (name === '(idle)') return '(idle — waiting for I/O)';
  if (name === '(garbage collector)') return '(garbage collector)';
  if (name === '(program)') return '(program — V8/native)';
  const pkg = /node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)/.exec(url)?.[1];
  if (pkg) return `npm: ${pkg.replace('\\', '/')}`;
  if (url.startsWith('node:') || url === '') return 'node internals';
  if (/[\\/](dist|src)[\\/]/.test(url))
    return `our code: ${/[\\/](?:dist|src)[\\/]([^\\/]+[\\/]?[^\\/]*)/.exec(url)?.[1] ?? 'app'}`;
  return 'other';
}

export function summarizeProfile(path: string, top = 15): string {
  const profile = JSON.parse(readFileSync(path, 'utf8')) as Profile;
  const totalMs = (profile.endTime - profile.startTime) / 1000;
  const totalSamples = profile.samples.length;
  const msPerSample = totalMs / Math.max(1, totalSamples);
  const byCategory = new Map<string, number>();
  const byFunction = new Map<string, number>();
  for (const node of profile.nodes) {
    const hits = node.hitCount ?? 0;
    if (hits === 0) continue;
    const { functionName, url, lineNumber } = node.callFrame;
    const name = functionName || '(anonymous)';
    const cat = category(url, name);
    byCategory.set(cat, (byCategory.get(cat) ?? 0) + hits);
    const shortUrl = url
      .replace(/^.*?(node_modules[\\/]|[\\/]dist[\\/]|[\\/]src[\\/])/, '$1')
      .replaceAll('\\', '/');
    const key = `${name} ${shortUrl ? `(${shortUrl}:${String(lineNumber + 1)})` : ''}`;
    byFunction.set(key, (byFunction.get(key) ?? 0) + hits);
  }
  const pct = (hits: number): string => `${((hits / totalSamples) * 100).toFixed(1)} %`;
  const lines = [
    `profile ${path}: ${totalMs.toFixed(0)} ms, ${String(totalSamples)} samples (${msPerSample.toFixed(2)} ms each)`,
    '',
    '| category | self time |',
    '| --- | --- |',
  ];
  for (const [cat, hits] of [...byCategory].sort((a, b) => b[1] - a[1]).slice(0, 14))
    lines.push(`| ${cat} | ${pct(hits)} |`);
  lines.push('', `| top ${String(top)} functions by self time | self |`, '| --- | --- |');
  for (const [fn, hits] of [...byFunction].sort((a, b) => b[1] - a[1]).slice(0, top))
    lines.push(`| \`${fn.trim()}\` | ${pct(hits)} |`);
  return lines.join('\n');
}

// CLI only when run directly: run.ts imports summarizeProfile with its own flags in argv.
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href && process.argv[2])
  console.log(summarizeProfile(process.argv[2]));
