// Edge 版（インストール不要・1 ファイル）を組み立てる：node scripts/build-edge.js → edge-agent.html
// 本体の public/style.css と public/character.svg を読み取り専用で使い、edge/ のファイルと合わせて 1 つにまとめる。
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(root, p), 'utf8');
const css = read('public/style.css') + '\n' + read('edge/edge.css');
const svg = readFileSync(path.join(root, 'public/character.svg')).toString('base64');
const js = "'use strict';\n" + read('edge/backend.js') + '\n' + read('edge/app.js');

if (/fetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon|EventSource|importScripts/.test(js)) throw new Error('通信を行う API が含まれています');
if (js.includes('</script')) throw new Error('スクリプト内に </script があります');

const html = read('edge/index.template.html')
  .replace('/*STYLE*/', () => css)
  .replace('/*CHARACTER*/', () => `data:image/svg+xml;base64,${svg}`)
  .replace('/*SCRIPT*/', () => js);
const outside = html.replace(/<script>[\s\S]*<\/script>/, '');
if (/(?:src|href)="(?!data:)/.test(outside)) throw new Error('外部ファイルの参照が残っています');
writeFileSync(path.join(root, 'edge-agent.html'), html);
console.log(`edge-agent.html を作成しました（${Buffer.byteLength(html)} バイト）`);
