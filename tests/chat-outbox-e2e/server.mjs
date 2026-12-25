#!/usr/bin/env node
/**
 * Isolated fixture for Playwright chat outbox tests.
 */

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import webpack from 'webpack';
import config from './webpack.config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '../..');
const bundleDir = path.join(projectRoot, '.tmp/chat-outbox-e2e');
const port = Number.parseInt(process.env.CHAT_OUTBOX_E2E_PORT || '3398', 10);

await new Promise((resolve, reject) => {
  webpack(config, (err, stats) => {
    if (err) {
      reject(err);
      return;
    }
    if (stats?.hasErrors()) {
      reject(new Error(stats.toString({ colors: false, errors: true })));
      return;
    }
    resolve();
  });
});

const html = await fs.readFile(path.join(here, 'index.html'), 'utf8');

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  if (url.pathname === '/composer.html') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(html.replace('/harness.js', '/composer.js'));
    return;
  }
  if (url.pathname === '/create.html') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(html.replace('/harness.js', '/create.js'));
    return;
  }
  if (['/harness.js', '/composer.js', '/create.js'].includes(url.pathname)) {
    try {
      const body = await fs.readFile(path.join(bundleDir, url.pathname.slice(1)), 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end(body);
      return;
    } catch (_) {
      res.writeHead(500);
      res.end('missing bundle');
      return;
    }
  }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(html);
});

server.listen(port, '127.0.0.1');
