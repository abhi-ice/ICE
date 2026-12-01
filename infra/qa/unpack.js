const fs=require('fs'), path=require('path');
const b=fs.readFileSync('/tmp/live_export.pack'); let o=0, n=0;
while(o<b.length){ const nl=b.readUInt32BE(o); o+=4; const nm=b.slice(o,o+nl).toString(); o+=nl;
  const sz=Number(b.readBigUInt64BE(o)); o+=8; const p='/tmp/restore/'+nm; fs.mkdirSync(path.dirname(p),{recursive:true});
  fs.writeFileSync(p,b.slice(o,o+sz)); o+=sz; n++; }
print('unpacked '+n);
