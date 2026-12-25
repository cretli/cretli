// Isolated fixture. Every HTTP request is intercepted, including the consent POST.
import { createHash, generateKeyPairSync } from 'node:crypto';
import { chromium } from 'playwright';
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
// Test configuration; in production the gateway and Cretli read these from their own config.
const parent = 'https://your-pc:3011';
const admin = 'https://cretli-admin.local:9443';
const token = 'b'.repeat(64);
const shellToken = 'd'.repeat(64);
const command = 'printf "%s" ' + 'a'.repeat(4096 - 'printf "%s" '.length);
const cwd = '/home/user/project';
let shellCwd = cwd;
const sha256 = createHash('sha256').update(command).digest('hex');
const html = (await readFile(new URL('confirm.html', import.meta.url), 'utf8'))
  .replace('__CRETLI_PARENT_ORIGIN__', parent);
const script = (await build({stdin:{resolveDir:process.cwd(),contents:`
    import './app_front/features/chat/widgets/consent/cr-consent-widget.js';
    import {mountAdminSetup} from './app_front/features/settings/adminSetup.js';
    import {adminShortcut} from './app_front/features/terminal/services/adminShortcut.js';
    import {initMobileBridge} from './app_front/core/mobileBridge.js';
    Object.assign(window,{mountAdminSetup,adminShortcut,initMobileBridge});
    import {setLang} from './app_front/i18n/index.js';
    window.langReady = setLang('pl');
  `},
  bundle:true, loader:{'.scss':'empty'}, write:false})).outputFiles[0].text;
const browser = await chromium.launch({channel:'chrome'});
try {
  const page = await browser.newPage({viewport:{width:390,height:830}});
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => console.error(error.message));
  let begin, proof, paired = false, verified = false;
  const credentialId = Buffer.from('test-credential');
  const client = await page.context().newCDPSession(page);
  await client.send('WebAuthn.enable');
  const { authenticatorId } = await client.send('WebAuthn.addVirtualAuthenticator', {options:{
    protocol:'ctap2',transport:'internal',hasUserVerification:true,isUserVerified:true,automaticPresenceSimulation:true,
  }});
  const {privateKey} = generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  await client.send('WebAuthn.addCredential',{authenticatorId,credential:{
    credentialId:credentialId.toString('base64'),isResidentCredential:false,rpId:'cretli-admin.local',
    privateKey:privateKey.export({type:'pkcs8',format:'der'}).toString('base64'),signCount:0,
  }});
  const finishReview = Promise.withResolvers();
  await page.context().route('**/*', async route => {
    const url = new URL(route.request().url());
    const path = url.origin + url.pathname;
    if (path === parent+'/') return route.fulfill({contentType:'text/html',body:'<cr-consent-widget></cr-consent-widget>'});
    if (path === parent+'/api/admin/history') return route.fulfill({ json: { items: [
      { at: Date.now(), command: '<b>demo</b>', status: 'done', code: 0, approvalMethod: 'phone', ref: 'example',
        assessments: { pl: [{ model: 'model-a', level: 'high' }] } },
    ] } });
    if (path === parent+'/api/admin/consents/demo') return route.fulfill({json:{ok:true,url:admin+'/#'+token}});
    if (path === parent+'/api/admin/consents/progress/review') {
      const after = route.request().postDataJSON().after;
      assert.ok(after === 0 || after === 1);
      if (after) await finishReview.promise;
      return route.fulfill({ json: { ref: 'progress', pending: !after, revision: after + 1,
        analysis: { summary: after ? 'high' : 'unknown', reviews: [
          { model: 'first', level: 'low', risk: 'Read only', effect: 'Detail '.repeat(30) + 'end', elapsedMs: 1250 },
          after ? { model: 'second', level: 'high', risk: 'Warning', effect: 'Changes', elapsedMs: 2000 }
            : { model: 'second', pending: true },
        ] } } });
    }
    if (path === parent+'/api/admin/consents/demo/review') return route.fulfill({json:{
      ref:'0123456789abcdef01234567',analysis:{effect:'<b>Read only</b>',level:'low',risk:'No changes',model:'test'}}});
    if (path === parent+'/api/admin/consents/shell/review') return route.fulfill({json:{analysis:null}});
    if (path === parent+'/api/settings') return route.fulfill({json:{ok:true,adminParentOrigin:parent}});
    if (path === parent+'/api/admin/consents/shell') return route.fulfill({json:{ok:true,url:admin+'/#'+shellToken}});
    if (path === admin+'/') return route.fulfill({contentType:'text/html',body:html,
      headers:{'Content-Security-Policy':"frame-ancestors 'none'"}});
    if (path === admin+'/setup') return route.fulfill({contentType:'text/html',body:html,
      headers:{'Content-Security-Policy':'frame-ancestors '+parent,'Permissions-Policy':'publickey-credentials-get=(self), publickey-credentials-create=(self)'}});
    if (path === admin+'/embed') return route.fulfill({contentType:'text/html',body:html,
      headers:{'Content-Security-Policy':'frame-ancestors '+parent,'Permissions-Policy':'publickey-credentials-get=(self), publickey-credentials-create=()'}});
    if (path === admin+'/confirm') {
      const data = route.request().postDataJSON();
      if (data.op === 'setup') return route.fulfill({json:{paired,pairing:!paired,phone:'abcd'.repeat(16),phones:['1234'.repeat(16)]}});
      if (data.op === 'revoke-begin') {
        assert.equal(data.keyId,'1234'.repeat(16));
        assert.equal(data.embedded,true);
        return route.fulfill({json:{ref:'revoke',keyId:data.keyId,options:{publicKey:{
          challenge:token,rpId:'cretli-admin.local',userVerification:'required',
          allowCredentials:[{type:'public-key',id:credentialId.toString('base64url')}]}}}});
      }
      if (data.op === 'revoke-finish') {
        assert.equal(data.ref,'revoke');
        assert.ok(data.response.response.signature);
        return route.fulfill({json:{status:'revoked'}});
      }
      if (data.op === 'phone-register') {
        const context = JSON.parse(Buffer.from(data.response.response.clientDataJSON,'base64url'));
        assert.equal(context.topOrigin,parent);
        assert.equal(context.crossOrigin,true);
        assert.equal(data.ref,'test-phone');
        return route.fulfill({json:{status:'paired'}});
      }
      if (data.op === 'phone-confirm') {
        assert.equal(data.fingerprint,'abcd'.repeat(16));
        return route.fulfill({json:{ref:'test-phone',fingerprint:data.fingerprint,options:{publicKey:{
          challenge:token,rpId:'cretli-admin.local',userVerification:'required',
          allowCredentials:[{type:'public-key',id:credentialId.toString('base64url')}]}}}});
      }
      if (data.op === 'pair' && data.embedded && data.code==='demo') return route.fulfill({json:{publicKey:{
        rp:{id:'cretli-admin.local',name:'Test'},user:{id:'YWFh',name:'Test',displayName:'Test'},
        challenge:token,pubKeyCredParams:[{type:'public-key',alg:-7}],authenticatorSelection:{userVerification:'required'}}}});
      if (data.op === 'register' || data.op === 'verify-probe') {
        const context = JSON.parse(Buffer.from(data.response.response.clientDataJSON,'base64url'));
        assert.equal(context.topOrigin,parent);
        assert.equal(context.crossOrigin,true);
        if (data.op === 'register') paired = true;
        else verified = true;
        return route.fulfill({json:{status:verified?'verified':'paired'}});
      }
      if (data.op === 'approve') {
        proof = data.response;
        return route.fulfill({json:data.token === shellToken ? {status:'running'} : {status:'done',code:0}});
      }
      if (data.token === shellToken) {
        return route.fulfill({json:{id:'f'.repeat(24),chat:'terminal-1',action:'shell',command,cwd:shellCwd,sha256,
          description:'Polecenie powłoki jako root.',
          options:{publicKey:{allowCredentials:[{type:'public-key',id:credentialId.toString('base64url')}],challenge:'YWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFh',rpId:'cretli-admin.local',userVerification:'required'}}}});
      }
      begin = data;
      return route.fulfill({json:{id:'0123456789abcdef01234567',chat:'01234567-1234-1234-1234-0123456789ab',command:'/usr/sbin/smartctl -l error /dev/nvme3',description:'Odczyt dziennika błędów Samsung 970 EVO 500 GB.',
        options:{publicKey:{allowCredentials:[{type:'public-key',id:credentialId.toString('base64url')}],challenge:'YWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFh',rpId:'cretli-admin.local',userVerification:'required'}}}});
    }
    return route.abort();
  });
  await page.goto(parent);
  await page.addScriptTag({content:script});
  await page.evaluate(() => window.langReady);
  const tokens = await readFile(new URL('../app_front/css/tokens.scss', import.meta.url),'utf8');
  await page.addStyleTag({content:tokens.replace(/\/\/.*$/gm,'') +
    'body{background:var(--cr-surface);font-family:var(--cr-font-ui);padding:8px}cr-consent-widget{padding:var(--cr-space-3)}'});
  const card = page.locator('cr-consent-widget');
  await card.evaluate(el => { el.item = { id: 'preview', chatId: 'demo', state: 'live',
    props: { kind: 'admin_run', consent_id: 'progress' }, consent: { ref: 'progress', expiresAt: Date.now() + 120000 } }; });
  await card.getByText(/Niepełna ocena ryzyka/).waitFor();
  await card.getByRole('timer').waitFor();
  assert.equal(await card.locator('time.urgent').count(), 0);
  await card.getByText(/1,25 s/).waitFor();
  await card.getByRole('tabpanel').getByRole('button').click();
  finishReview.resolve();
  await card.getByText(/Wysokie ryzyko/).waitFor();
  assert.match(await card.getByRole('tabpanel').innerText(), /Detail end/);
  assert.match(await card.getByRole('tab', { selected: true }).innerText(), /first/);
  await card.evaluate(el => { el.item = { ...el.item, consent: { ...el.item.consent, expiresAt: Date.now() + 950 } }; });
  await card.locator('time.urgent').getByText('0:01').waitFor();
  await card.getByText('Czas na podpis minął').waitFor();
  assert.ok(await card.locator('[data-option-id=once]').isDisabled());
  await card.evaluate(el => {el.item={id:'widget',chatId:'01234567-1234-1234-1234-0123456789ab',state:'live',props:{kind:'admin_run',consent_id:'demo'},
    consent:{description:'Odczyt dziennika błędów Samsung 970 EVO 500 GB.',ref:'0123456789abcdef01234567',expiresAt:Date.now()+120000}};});
  await page.waitForFunction(() => document.querySelector('cr-consent-widget')._adminParentOrigin);
  await card.getByText('<b>Read only</b>').waitFor();
  assert.equal(await card.getByRole('tab').count(), 0);
  await card.evaluate(el => {
    const data = el._adminAnalysis.data;
    el._adminAnalysis = { ...el._adminAnalysis, data: { reviews: [
      data, { model: 'offline', unavailable: true },
      { model: 'model-with-a-long-name-for-small-screens', effect: 'Long '.repeat(60) + 'end', level: 'high', risk: 'Danger' },
      { model: 'other', effect: 'Check', level: 'medium', risk: 'Warning' },
    ] } };
  });
  const tabs = card.getByRole('tab');
  const panel = card.getByRole('tabpanel');
  assert.equal(await tabs.count(), 4);
  assert.equal(await tabs.first().getAttribute('aria-selected'), 'true');
  assert.match(await panel.innerText(), /Danger/);
  assert.doesNotMatch(await panel.innerText(), /end/);
  await panel.getByRole('button').click();
  assert.match(await panel.innerText(), /end/);
  await tabs.first().press('ArrowRight');
  assert.match(await panel.innerText(), /Warning/);
  await tabs.last().click();
  assert.match(await panel.innerText(), /Brak odpowiedzi/);
  await tabs.first().click();
  assert.doesNotMatch(await panel.innerText(), /end/);
  await tabs.nth(2).click();
  await panel.getByText('<b>Read only</b>').waitFor();
  await card.locator('[data-option-id=once]').click();
  const frame = page.frameLocator('iframe');
  await frame.locator('#approve').waitFor();
  assert.deepEqual(begin,{op:'begin',token,embedded:true});
  assert.equal(await frame.locator('#code').isVisible(),false);
  assert.equal(await frame.locator('body').evaluate(() => document.featurePolicy.allowsFeature('publickey-credentials-get')),true);
  assert.equal(await card.locator('iframe').getAttribute('src'),admin+'/embed');
  assert.equal(page.context().pages().length,1);
  for (const [width,theme] of [[320,'dark'],[390,'light'],[700,'dark']]) {
    await page.setViewportSize({width,height:800});
    await page.evaluate(t=>{document.documentElement.dataset.theme=t;},theme);
    await frame.locator('main').evaluate(async el => {
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      if (el.scrollWidth > el.clientWidth || el.offsetHeight > innerHeight + 1) throw Error('frame overflow');
    });
    assert.ok(await card.evaluate(el=>el.scrollWidth <= el.clientWidth));
    assert.equal(await frame.locator('html').getAttribute('data-theme'),theme);
    if (process.env.ADMIN_PREVIEW) await page.screenshot({path:process.env.ADMIN_PREVIEW+width+'.png'});
  }
  await frame.locator('#approve').click();
  await frame.getByText('Operacja zakończona.', {exact:false}).waitFor();
  const data = JSON.parse(Buffer.from(proof.response.clientDataJSON,'base64url'));
  assert.equal(data.origin,admin);
  assert.equal(data.crossOrigin,true);
  assert.equal(data.topOrigin,parent);
  await card.evaluate(el=>{el.item={...el.item,state:'done'};});
  await card.locator('iframe').waitFor({state:'detached'});
  // Android WebView without PublicKeyCredential must never open the broken frame.
  await page.evaluate(() => {
    Object.defineProperty(window, 'PublicKeyCredential', {value:undefined});
    window.open = () => ({location:{replace(url){ window.testFallback = url; }}});
  });
  await card.evaluate(el=>{el.item={...el.item,state:'live'};});
  await card.locator('[data-option-id=once]').click();
  await page.waitForFunction(() => window.testFallback);
  assert.equal(await page.evaluate(() => window.testFallback),admin+'/#'+token);
  assert.equal(await card.locator('iframe').count(),0);
  // Shell consent: the embedded view shows full details, unlocks after scrolling, and signs with topOrigin.
  proof = null;
  await page.setViewportSize({width:390,height:700});
  await page.goto(parent);
  await page.addScriptTag({content:script});
  await page.evaluate(() => window.langReady);
  await card.evaluate(el => {el.item={id:'shell',chatId:'terminal-1',state:'live',props:{kind:'admin_run',consent_id:'shell'},
    consent:{description:'shell',ref:'f'.repeat(24),expiresAt:Date.now()+300000}};});
  await page.waitForFunction(() => document.querySelector('cr-consent-widget')._adminParentOrigin);
  await card.locator('[data-option-id=once]').click();
  await frame.locator('#command').waitFor();
  assert.equal(await frame.locator('#command').textContent(),command);
  assert.equal(await frame.locator('#cwd').textContent(),'Katalog: «'+cwd+'»');
  assert.equal(await frame.locator('#digest').textContent(),'SHA-256 treści (bez katalogu) '+sha256);
  assert.equal(await frame.locator('#warning').isVisible(),true);
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve,200)));
  assert.equal(await frame.locator('#approve').isDisabled(),true);
  await frame.locator('#end').evaluate(el => el.scrollIntoView());
  await frame.locator('#approve:not([disabled])').waitFor();
  await frame.locator('#approve').click();
  await frame.getByText('wynik pojawi się w czacie', {exact:false}).waitFor();
  const shellProof = JSON.parse(Buffer.from(proof.response.clientDataJSON,'base64url'));
  assert.equal(shellProof.origin,admin);
  assert.equal(shellProof.crossOrigin,true);
  assert.equal(shellProof.topOrigin,parent);
  // Full page: complete text, no hidden overflow, consent only after reaching the end.
  for (const [width,theme] of [[320,'dark'],[390,'light'],[700,'dark']]) {
    await page.setViewportSize({width,height:700});
    await page.emulateMedia({colorScheme:theme});
    await page.goto('about:blank');
    await page.goto(admin+'/#'+shellToken);
    await page.locator('#command').waitFor();
    assert.equal(await page.locator('#command').textContent(),command);
    assert.ok(await page.locator('#command').evaluate(el => el.scrollHeight <= el.clientHeight + 1 &&
      el.scrollWidth <= el.clientWidth + 1 && getComputedStyle(el).whiteSpace === 'pre-wrap' &&
      document.documentElement.scrollWidth <= innerWidth));
    assert.equal(await page.locator('#cwd').textContent(),'Katalog: «'+cwd+'»');
    assert.equal(await page.locator('#digest').textContent(),'SHA-256 treści (bez katalogu) '+sha256);
    assert.ok((await page.locator('#warning').textContent()).includes('root'));
    assert.equal(await page.locator('#warning').isVisible(),true);
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve,200)));
    assert.equal(await page.locator('#approve').isDisabled(),true);
    if (process.env.ADMIN_PREVIEW) await page.screenshot({path:process.env.ADMIN_PREVIEW+'shell-'+width+'.png',fullPage:true});
    await page.locator('#end').evaluate(el => el.scrollIntoView());
    await page.waitForFunction(() => !document.querySelector('#approve').disabled);
  }
  // Directories that differ only in spaces must not look alike.
  const rendered = [];
  for (const variant of ['/tmp/demo', '/tmp/demo ', '/tmp/demo  ']) {
    shellCwd = variant;
    await page.goto('about:blank');
    await page.goto(admin+'/#'+shellToken);
    await page.locator('#cwd').waitFor();
    rendered.push(await page.locator('#cwd').evaluate(el => ({
      text: el.innerText,
      spaces: [...el.querySelectorAll('.space')].map(space => space.getBoundingClientRect().width > 3 &&
        getComputedStyle(space).backgroundColor !== 'rgba(0, 0, 0, 0)'),
    })));
  }
  assert.deepEqual(rendered.map(row => row.spaces), [[], [true], [true, true]]);
  assert.equal(rendered[0].text, 'Katalog: «/tmp/demo»');
  assert.ok(rendered[1].text.startsWith('Katalog: «/tmp/demo »'), rendered[1].text);
  assert.ok(rendered[2].text.startsWith('Katalog: «/tmp/demo  »'), rendered[2].text);
  shellCwd = cwd;
  await page.goto('about:blank');
  await page.goto(admin+'/#'+shellToken);
  await page.locator('#end').evaluate(el => el.scrollIntoView());
  await page.waitForFunction(() => !document.querySelector('#approve').disabled);
  proof = undefined;
  await page.locator('#approve').click();
  await page.getByText('wynik pojawi się w terminalu', {exact:false}).waitFor();
  assert.equal(JSON.parse(Buffer.from(proof.response.clientDataJSON,'base64url')).origin,admin);
  await page.goto(parent);
  await page.addScriptTag({content:script});
  await page.evaluate(async url => {
    await window.langReady;
    document.body.innerHTML='<div id="admin-setup-root"></div><div id="term"></div>';
    window.mountAdminSetup();
    const terminal = {pane:document.querySelector('#term')};
    window.open = target => {window.shortcut = target;};
    window.adminShortcut(terminal, 'https://example.org/#'+'b'.repeat(64));
    if (terminal.pane.children.length) throw Error('untrusted shortcut');
    window.adminShortcut(terminal, url.slice(0,30));
    window.adminShortcut(terminal, url.slice(30));
  },admin+'/#'+token);
  await frame.locator("#code").waitFor();
  await page.getByText('Historia operacji Admin').click();
  await page.waitForFunction(() => document.querySelector("[data-history]").parentElement.open);
  await page.getByText(/Aplikacja Android.*Kod zakończenia 0/s).click();
  await page.getByText('<b>demo</b>').waitFor();
  await page.getByText(/model-a · wysokie/).waitFor();
  await frame.locator('#code').waitFor();
  await page.locator('#term cr-bar-button').click();
  assert.equal(await page.evaluate(()=>window.shortcut),admin+'/#'+token);
  await frame.locator('#code').fill('demo');
  await frame.locator('#approve').click();
  await frame.getByText('Przetestuj klucz').click();
  await frame.getByText('Podpis poprawny.',{exact:false}).waitFor();
  assert.ok(paired && verified);
  await frame.getByText('abcd abcd abcd',{exact:false}).waitFor();
  await frame.locator('#confirmPhone').click();
  await frame.getByText('Telefon dodany.',{exact:false}).waitFor();
  await frame.getByText('Cofnij dostęp').click();
  await frame.getByText(/Cofnięto dostęp/).waitFor();
  // The phone opens while a cold model is still generating the assessment.
  await page.route(parent+'/api/admin/consents/demo/review', async route => {
    await new Promise(resolve => setTimeout(resolve, 5000));
    await route.fallback();
  });
  // Android exposes WebAuthn but the admin site is not associated with the app.
  await page.goto(parent);
  await page.addScriptTag({content:script});
  await page.evaluate(async () => {
    await window.langReady;
    window.opened = [];
    window.nativeCalls = [];
    window.cretliMobileTransport = {
      postMessage(raw) {
        const {id,command,url} = JSON.parse(raw);
        if (command === 'adminPhone') window.nativeCalls.push(JSON.parse(raw));
        if (command === 'openExternal') window.opened.push(url);
        this.onmessage({data:JSON.stringify({id,protocol:1,platform:'android',origin:location.origin,ok:true,adminPhone:true})});
      }
    };
    // Mount synchronously before the activation promise resolves.
    window.initMobileBridge();
    document.body.insertAdjacentHTML('beforeend','<div id="admin-setup-root"></div>');
    window.mountAdminSetup();
    document.querySelector('cr-consent-widget').item = {
      id:'widget',chatId:'01234567-1234-1234-1234-0123456789ab',state:'live',
      props:{kind:'admin_run',consent_id:'demo'},
      consent:{description:'Test',ref:'0123456789abcdef01234567',expiresAt:Date.now()+120000}
    };
  });
  await page.waitForFunction(() => document.querySelector('cr-consent-widget')._adminParentOrigin);
  await card.locator('[data-option-id=once]').click();
  await page.waitForFunction(() => window.opened.length === 1);
  await card.locator('[data-option-id=phone]').click();
  await page.waitForFunction(() => window.nativeCalls.length === 1);
  await page.locator('#admin-setup-root cr-bar-button').first().click();
  const [review,enroll] = await page.evaluate(() => window.nativeCalls);
  assert.equal(review.ref,'0123456789abcdef01234567');
  assert.equal(review.chat,'01234567-1234-1234-1234-0123456789ab');
  assert.equal(review.token,token);
  assert.equal(review.consentId,'demo');
  assert.equal(review.review.ref, review.ref);
  assert.equal(review.review.analysis.effect, '<b>Read only</b>');
  assert.equal(enroll.pair,true);
  await page.getByText('Otwórz parowanie w osobnej karcie').click();
  assert.deepEqual(await page.evaluate(() => window.opened),[admin+'/#'+token,admin+'/']);
  assert.equal(await page.locator('iframe').count(),0);
  console.log('OK');
} finally { await browser.close(); }
