// Offline test: runs the real migration runner with a fake Vault, PostgreSQL and Prisma.
// Run from the repository root: node scripts/tests/migration-runner.test.cjs
const fs=require('fs'),Module=require('module'),cp=require('child_process'),https=require('https'),{EventEmitter}=require('events');
const runner = 'kubernetes/migrations/migration-runner.cjs';
// state: number of applied migrations, or a special state of the database.
const [, , mode, source, state] = process.argv;

if (!mode) {
  const ok = 'PRODUCTION-MIGRATION-DEPLOY-PASS', checked = 'PRODUCTION-MIGRATION-PREFLIGHT-PASS';
  const cases = [
    // mode, database, state, exit code, text, applies migrations
    ['preflight', 'restored', 'all', 0, checked, false],
    ['preflight', 'restored', '6', 0, '2 pending', false],
    ['preflight', 'empty', '0', 0, '8 pending', false],
    ['deploy', 'restored', 'all', 0, ok, false],
    ['deploy', 'restored', '6', 0, ok, true],
    ['deploy', 'empty', '0', 0, ok, true],
    ['deploy', 'empty', 'all', 0, ok, false],
    ['deploy', 'restored', '0', 1, 'Production schema is empty', false],
    ['deploy', 'empty', 'foreign', 1, 'no migration history', false],
    ['deploy', 'restored', 'newer', 1, 'does not belong to this image', false],
    ['deploy', 'restored', 'gap', 1, 'does not belong to this image', false],
    ['deploy', 'restored', 'unfinished', 1, 'unfinished migration', false],
    ['deploy', 'restored', 'broken', 1, 'Migration deployment failed: exit=1, code=P3018', true],
    ['verify', 'restored', 'all', 1, 'Invalid migration mode', false],
  ];
  let bad = 0;
  for (const [name, db, at, code, text, deploys] of cases) {
    const result = cp.spawnSync(process.execPath, [__filename, name, db, at], { encoding: 'utf8' });
    const output = result.stdout + result.stderr;
    const good = result.status === code && output.includes(text) && output.includes('PRISMA deploy') === deploys && !output.includes('secret-host');
    if (!good) { bad++; console.log(output); }
    console.log(`${good ? 'ok' : 'FAIL'} - ${name} ${db}, state ${at}`);
  }
  console.log(bad ? 'MIGRATION-RUNNER-TEST-FAIL' : 'MIGRATION-RUNNER-TEST-PASS');
  process.exit(bad ? 1 : 0);
}

const real=fs.readFileSync,rd=fs.readdirSync;
const names=rd('backend/prisma/migrations',{withFileTypes:true}).filter(e=>e.isDirectory());
fs.readFileSync=(p,...a)=>/^\/(vault|rds)/.test(p)?'x':real(p,...a);fs.readdirSync=(p,...a)=>/^\/app/.test(p)?names:rd(p,...a);
const row=name=>({migration_name:name,finished_at:1,rolled_back_at:null}),list=names.map(n=>n.name).sort();
const counts={all:8,broken:6,unfinished:8,foreign:0,newer:8,gap:8};
let history=list.slice(0,counts[state]??Number(state)).map(row);
if(state==='newer')history.push(row('29990101000000_newer'));if(state==='gap')history.splice(2,1);if(state==='unfinished')history[7].finished_at=null;
class Client{async connect(){}async end(){}async query(q){if(/FROM public\._prisma_migrations/.test(q))return{rows:history};if(/total/.test(q))return{rows:[{total:history.length||state==='foreign'?12:0,history:history.length?1:0}]};return{rows:[{owner:'restaurant_migrator',can_create:true,database:'restaurant_prod',ssl:true,username:'restaurant_migrator'}]};}}
const cr=Module.createRequire;Module.createRequire=p=>/^\/app/.test(p)?(n=>({Client})):cr(p);
cp.spawnSync=(c,a)=>{const op=a[a.length-1];console.log('PRISMA',op);if(op==='deploy'){if(state==='broken')return{status:1,stdout:'secret-host',stderr:'Error: P3018'};history=list.map(row);return{status:0,stdout:'',stderr:''};}return history.length===8?{status:0,stdout:'up to date',stderr:''}:{status:1,stdout:'have not yet been applied',stderr:''};};
https.request=(u,o,cb)=>{const r=new EventEmitter();r.end=()=>{const s=new EventEmitter();s.statusCode=200;cb(s);s.emit('data',JSON.stringify({auth:{client_token:'t',policies:['restaurant-migrator']},data:{data:{username:'restaurant_migrator',password:'p'},username:'restaurant_migrator',password:'p'}}));s.emit('end');};return r;};
process.env.VAULT_ADDR='https://10.0.1.2:8200';process.env.DB_HOST='a.rds.amazonaws.com';process.argv=[process.argv[0],runner,mode,source];
require(require('path').resolve(runner));
