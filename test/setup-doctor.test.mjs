import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  formatDoctorReport,
  hasShieldHook,
  inspectHooks,
  installHooks,
  resolveClientConfigPath,
  runDoctor,
  uninstallHooks,
} from '../src/shield/setup.mjs';

const CLI = fileURLToPath(new URL('../bin/acp-quota-shield.mjs', import.meta.url));

test('setup: installHooks merges safely without overwriting existing hooks, supports dry-run and clean uninstall', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-setup-'));
  const homeDir = path.join(root, 'home');
  const projectDir = path.join(root, 'proj');
  fs.mkdirSync(path.join(projectDir, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, '.agents'), { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  try {
    // Pre-populate existing user settings & hooks that must be preserved verbatim
    const claudePath = resolveClientConfigPath('claude', { scope: 'project', cwd: projectDir, homeDir });
    fs.writeFileSync(
      claudePath,
      JSON.stringify(
        {
          permissions: { deny: ['Bash(sudo *)'] },
          hooks: { PostToolUse: [{ matcher: 'Grep', hooks: [{ type: 'command', command: 'echo custom-grep' }] }] },
        },
        null,
        2,
      ),
    );
    const agyPath = resolveClientConfigPath('agy', { scope: 'project', cwd: projectDir, homeDir });
    fs.writeFileSync(
      agyPath,
      JSON.stringify({ 'my-linter': { PostToolUse: [{ matcher: 'edit_file', hooks: [{ type: 'command', command: './lint.sh' }] }] } }, null, 2),
    );

    // 1. Dry-run must not modify files on disk
    const dry = installHooks({ clients: ['all'], scope: 'project', cwd: projectDir, homeDir, dryRun: true });
    assert.equal(dry.length, 3);
    assert.ok(dry.every((r) => r.action === 'would-write' && typeof r.preview === 'string'));
    assert.equal(hasShieldHook('claude', JSON.parse(fs.readFileSync(claudePath, 'utf8'))), false);
    assert.equal(fs.existsSync(resolveClientConfigPath('codex', { scope: 'project', cwd: projectDir, homeDir })), false);

    // 2. Real install across claude, codex, agy
    const res = installHooks({ clients: ['all'], scope: 'project', cwd: projectDir, homeDir, spillDir: path.join(root, 'spill') });
    assert.equal(res.find((r) => r.client === 'claude').action, 'updated');
    assert.equal(res.find((r) => r.client === 'codex').action, 'created');
    assert.equal(res.find((r) => r.client === 'agy').action, 'updated');

    const claudeAfter = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
    assert.deepEqual(claudeAfter.permissions, { deny: ['Bash(sudo *)'] });
    assert.equal(claudeAfter.hooks.PostToolUse.length, 2, 'Custom Grep hook + Quota Shield hook must both exist');
    assert.equal(hasShieldHook('claude', claudeAfter), true);

    const agyAfter = JSON.parse(fs.readFileSync(agyPath, 'utf8'));
    assert.ok(agyAfter['my-linter'], 'Existing agy hook must be preserved');
    assert.equal(hasShieldHook('agy', agyAfter), true);

    // 3. Re-running install is idempotent (does not duplicate entries)
    const second = installHooks({ clients: ['all'], scope: 'project', cwd: projectDir, homeDir, spillDir: path.join(root, 'spill') });
    assert.ok(second.every((r) => r.action === 'unchanged'));
    assert.equal(JSON.parse(fs.readFileSync(claudePath, 'utf8')).hooks.PostToolUse.length, 2);

    // 4. inspectHooks reports all 3 project hooks installed and user hooks not installed
    const inspected = inspectHooks({ cwd: projectDir, homeDir });
    assert.equal(inspected.filter((h) => h.scope === 'project' && h.installed).length, 3);
    assert.equal(inspected.filter((h) => h.scope === 'user' && h.installed).length, 0);

    // 5. Uninstall removes only acp-quota-shield entries and preserves user entries
    const un = uninstallHooks({ clients: ['all'], scope: 'project', cwd: projectDir, homeDir });
    assert.ok(un.every((r) => r.action === 'removed'));

    const claudeClean = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
    assert.equal(hasShieldHook('claude', claudeClean), false);
    assert.equal(claudeClean.hooks.PostToolUse.length, 1);
    assert.equal(claudeClean.hooks.PostToolUse[0].matcher, 'Grep');

    const agyClean = JSON.parse(fs.readFileSync(agyPath, 'utf8'));
    assert.equal(hasShieldHook('agy', agyClean), false);
    assert.ok(agyClean['my-linter']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('setup: user-scope agy path resolves to ~/.gemini/config/hooks.json and malformed JSON throws safely', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-setup-user-'));
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  try {
    const agyUser = resolveClientConfigPath('agy', { scope: 'user', cwd: root, homeDir });
    assert.equal(agyUser, path.join(homeDir, '.gemini', 'config', 'hooks.json'));

    const bad = resolveClientConfigPath('codex', { scope: 'project', cwd: root, homeDir });
    fs.mkdirSync(path.dirname(bad), { recursive: true });
    fs.writeFileSync(bad, '{ invalid json');
    assert.throws(() => installHooks({ clients: ['codex'], scope: 'project', cwd: root, homeDir }), /Invalid JSON/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI init & doctor: end-to-end JSON + text diagnostics report healthy state', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-doctor-cli-'));
  const homeDir = path.join(root, 'home');
  const spillDir = path.join(root, 'spill');
  fs.mkdirSync(homeDir, { recursive: true });
  try {
    const initJson = execFileSync(
      process.execPath,
      [CLI, 'init', '--client', 'codex,agy', '--cwd', root, '--home', homeDir, '--spill-dir', spillDir, '--json'],
      { encoding: 'utf8' },
    );
    const initRes = JSON.parse(initJson);
    assert.equal(initRes.length, 2);
    assert.ok(initRes.every((r) => r.action === 'created'));

    const docJson = execFileSync(
      process.execPath,
      [CLI, 'doctor', '--cwd', root, '--home', homeDir, '--spill-dir', spillDir, '--no-detect', '--json'],
      { encoding: 'utf8' },
    );
    const report = JSON.parse(docJson);
    assert.equal(report.ok, true);
    assert.ok(report.checks.every((c) => c.ok));
    assert.equal(report.hooks.find((h) => h.client === 'codex' && h.scope === 'project').installed, true);
    assert.equal(report.hooks.find((h) => h.client === 'agy' && h.scope === 'project').installed, true);
    assert.equal(report.hooks.find((h) => h.client === 'claude' && h.scope === 'project').installed, false);

    const reportText = formatDoctorReport(await runDoctor({ cwd: root, homeDir, spillDir, detectClis: false }));
    assert.match(reportText, /Overall: HEALTHY/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI stats --pretty: renders readable savings summary and per-agent table', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shield-stats-pretty-'));
  const statsFile = path.join(root, 'stats.json');
  try {
    const today = new Date().toLocaleDateString('sv-SE');
    fs.writeFileSync(
      statsFile,
      JSON.stringify({
        v: 1,
        days: {
          [today]: {
            'bot-web': { n: 20, hit: 6, before: 40000, tabsBefore: 0, tabs: 0, reminders: 0, json: 4000, repeats: 2000, crush: 24000 },
            'bot-api': { n: 10, hit: 2, before: 12000, tabsBefore: 0, tabs: 0, reminders: 0, json: 0, repeats: 1000, crush: 5000 },
          },
        },
      }),
    );
    const out = execFileSync(process.execPath, [CLI, 'stats', '--file', statsFile, '--range', 'all', '--pretty'], { encoding: 'utf8' });
    assert.match(out, /Quota Shield Savings \(all\)/);
    assert.match(out, /30 \(8 compressed, 26\.7% hit rate\)/);
    assert.match(out, /bot-web/);
    assert.match(out, /bot-api/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
