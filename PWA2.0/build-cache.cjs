const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const root=path.join(__dirname,'dist');
const hash=crypto.createHash('sha256');
const sw=path.join(root,'sw.js');
const source=fs.readFileSync(sw,'utf8');
hash.update(source);
const files=fs.readdirSync(root,{recursive:true}).map(s=>s.replaceAll('\\','/'))
  .filter(s=>/^(assets\/|face-v1\/|fonts\/|icon-|logo\.jpg|manifest\.webmanifest|face-worker\.js)/.test(s)
    && fs.statSync(path.join(root,s)).isFile() && !s.endsWith('.map')).sort();
for(const name of [...files,'index.html'])hash.update(name).update(fs.readFileSync(path.join(root,name)));
// Cache '/' instead of '/index.html' because Cloudflare Pages 308-redirects /index.html -> /.
const urls=['/',...files.map(s=>'/'+s)];
if(!source.includes('/*PRECACHE*/[]')) throw Error('Invalid service worker manifest');
fs.writeFileSync(sw,source.replace('__BUILD_ID__',hash.digest('hex').slice(0,20))
  .replace('/*PRECACHE*/[]',JSON.stringify(urls)));
