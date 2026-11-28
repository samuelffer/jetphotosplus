#!/usr/bin/env node
/*
 * JetPhotos+ · Gerador de Backup de Revisão Estável
 * -------------------------------------------------
 * Cria um snapshot completo da extensão (extension/) dentro de:
 *   backups/<nome-da-rev>/
 *     ├── extension/        (cópia limpa pronta para restaurar ou carregar)
 *     └── backup-info.json  (metadados: data, versão, arquivos, notas)
 *
 * Uso:
 *   node scripts/create-backup.mjs [tag] [nota]
 * Exemplo:
 *   node scripts/create-backup.mjs v2.1.0-stable "Multi-page, smart paging, Apple settings modal, dark mode"
 */

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)));
const EXT_DIR = join(ROOT, 'extension');
const BACKUPS_DIR = join(ROOT, 'backups');

const manifest = JSON.parse(readFileSync(join(EXT_DIR, 'manifest.json'), 'utf8'));
const version = manifest.version || '0.0.0';

const now = new Date();
const pad = n => String(n).padStart(2, '0');
const dateStamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
const timeStamp = `${pad(now.getHours())}${pad(now.getMinutes())}`;

const rawTag = process.argv[2] || `v${version}-stable`;
const note = process.argv[3] || 'Stable revision snapshot';
const safeTag = rawTag.replace(/[^a-zA-Z0-9._-]/g, '-');

mkdirSync(BACKUPS_DIR, { recursive: true });

let folderName = `${dateStamp}_${safeTag}`;
if (existsSync(join(BACKUPS_DIR, folderName))) {
  folderName = `${dateStamp}_${timeStamp}_${safeTag}`;
}

const targetDir = join(BACKUPS_DIR, folderName);
const targetExtDir = join(targetDir, 'extension');

mkdirSync(targetExtDir, { recursive: true });
cpSync(EXT_DIR, targetExtDir, {
  recursive: true,
  filter: (src) => !src.split(/[\\/]/).some(part => part.startsWith('.') && part !== '.')
});

function listFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...listFiles(full));
    else out.push({ path: relative(targetExtDir, full).replace(/\\/g, '/'), bytes: st.size });
  }
  return out;
}

const files = listFiles(targetExtDir);
const info = {
  backupId: folderName,
  createdAt: now.toISOString(),
  version,
  tag: safeTag,
  note,
  fileCount: files.length,
  totalBytes: files.reduce((sum, f) => sum + f.bytes, 0),
  files
};

writeFileSync(join(targetDir, 'backup-info.json'), JSON.stringify(info, null, 2) + '\n', 'utf8');

// Atualiza o índice backups/INDEX.md
const allBackups = readdirSync(BACKUPS_DIR)
  .map(name => {
    const infoPath = join(BACKUPS_DIR, name, 'backup-info.json');
    if (!existsSync(infoPath)) return null;
    try { return JSON.parse(readFileSync(infoPath, 'utf8')); } catch (_) { return null; }
  })
  .filter(Boolean)
  .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

const indexLines = [
  '# JetPhotos+ — Backups de Revisões Estáveis',
  '',
  'Snapshots imutáveis da pasta `extension/` prontos para restauração rápida ou carregamento direto no Chrome.',
  '',
  'Como criar um novo backup estável:',
  '```powershell',
  'node scripts/create-backup.mjs v2.1.0-stable "Descrição curta do marco"',
  '```',
  '',
  '| Backup | Versão | Data | Arquivos | Nota |',
  '| --- | --- | --- | --- | --- |',
  ...allBackups.map(b => `| \`${b.backupId}\` | \`${b.version}\` | ${b.createdAt.slice(0, 16).replace('T', ' ')} | ${b.fileCount} | ${b.note} |`),
  ''
];

writeFileSync(join(BACKUPS_DIR, 'INDEX.md'), indexLines.join('\n'), 'utf8');

console.log(JSON.stringify({ created: targetDir, version, fileCount: files.length, totalBytes: info.totalBytes }, null, 2));
