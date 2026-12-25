import { chromium } from 'playwright';
import { build } from 'esbuild';
import assert from 'node:assert/strict';
const script = (await build({stdin:{resolveDir:process.cwd(),contents:`
  import './app_front/components/ui/index.js';
  import {Terminal} from '@xterm/xterm';
  import {mountJumpToBottom} from './app_front/features/terminal/views/terminalTools.js';
  import {adminShortcut} from './app_front/features/terminal/services/adminShortcut.js';
  import {updateTerminalSelect} from './app_front/features/terminal/views/terminalSelect.js';
  import {initTerminalSendBar} from './app_front/features/terminal/views/terminalSendBar.js';
  import {selectTerminal} from './app_front/features/terminal/views/terminalSelect.js';
  import {terminals,terminalState} from './app_front/features/terminal/state/terminalStore.js';
  import {setLang} from './app_front/i18n/index.js';
  window.sent=[];
  window.ready=setLang('pl').then(()=>{
    for(const id of ['one','two']) terminals.push({id,title:id,_connectionStatus:'connected',
      ws:{readyState:1,send:body=>window.sent.push([id,JSON.parse(body).data])}});
    initTerminalSendBar();
    selectTerminal('one');
    window.signalAdmin=()=>{
      const target = terminals[1];
      target.onStatus=updateTerminalSelect;
      target.pane=document.createElement('div');
      target.unread=true;
      adminShortcut(target,'https://cretli-admin.local:9443/#'+'b'.repeat(64));
    };
    window.checkScroll=()=>new Promise(resolve=>{
      const term=new Terminal({rows:3,cols:12});
      const wrap=document.createElement('div');
      document.body.append(wrap);
      term.open(wrap);
      mountJumpToBottom(term,wrap);
      term.write('line\\r\\n'.repeat(12),()=>{term.scrollToTop();resolve();});
    });
  });`},bundle:true,loader:{'.scss':'empty','.css':'empty'},write:false})).outputFiles[0].text;
const browser=await chromium.launch({channel:'chrome'});
try {
  const page=await browser.newPage({viewport:{width:360,height:720},hasTouch:true});
  page.setDefaultTimeout(4000);
  page.on('pageerror',err=>console.error(err.message));
  await page.route('**/*',route=>route.fulfill({contentType:'text/html',body:`
    <div id="terminal-panel" class="active"><div id="terminal-sessions"></div>
    <div id="terminal-send-bar-wrap" class="terminal-send-bar-wrap"></div></div>`}));
  await page.goto('https://example.test');
  await page.addStyleTag({path:'public/dist/app-dev/index.css'});
  await page.addScriptTag({content:script});
  await page.evaluate(()=>window.ready);
  const input=page.locator('.send-keys-input');
  await input.fill('git status');
  await page.getByText('two',{exact:true}).tap();
  assert.equal(await input.inputValue(),'');
  await page.getByText('cadmin',{exact:true}).tap();
  assert.equal(await input.inputValue(),'cadmin ');
  await page.getByText('one',{exact:true}).tap();
  assert.equal(await input.inputValue(),'git status');
  for(const key of ['↓','Ctrl+C','Tab']) await page.getByText(key,{exact:true}).tap();
  assert.deepEqual(await page.evaluate(()=>window.sent),[['one','\x1b[B'],['one','\x03'],['one','\t']]);
  await page.evaluate(()=>localStorage.setItem('cretli-terminal-readonly','1'));
  await page.getByText('↑',{exact:true}).tap();
  assert.equal(await page.evaluate(()=>window.sent.length),3);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth));
  await page.evaluate(()=>window.signalAdmin());
  assert.equal(await page.locator('.terminal-unread').count(),1);
  await page.locator('.terminal-pending').tap();
  assert.equal(await page.locator('.terminal-unread,.terminal-pending').count(),0);
  assert.equal(await input.inputValue(),'cadmin ');
  await page.evaluate(()=>window.checkScroll());
  await page.locator('.terminal-jump-end').tap();
  await page.locator('.terminal-jump-end').waitFor({state:'hidden'});
  console.log('OK');
} finally { await browser.close(); }
