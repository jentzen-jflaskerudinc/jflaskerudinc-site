/* Salesforce login deadline checker: reads a Login History file and finds logins that are about to stop.
   Used three ways: as a Web Worker, on the page itself if workers are unavailable, and in the Node tests.
   Nothing here makes a network request. */
(function(root){
'use strict';

// Compare names without case, spaces or punctuation, so "Login Subtype", "LoginSubType" and "LOGIN_SUBTYPE" match.
function norm(s){return String(s).toLowerCase().replace(/[^a-z0-9]/g,'')}

/* ---------- What the file can contain ---------- */
var COLUMNS={
  subtype:['loginsubtype'],
  type:['logintype'],
  time:['logintime','logindate','logindatetime'],
  user:['username'],
  userId:['userid','user'],
  app:['application','applicationname'],
  status:['status','loginstatus'],
  ip:['sourceip','sourceipaddress'],
  apiType:['apitype'],
  apiVersion:['apiversion']
};
// Login Subtype, by the label Setup shows or the value the API stores
// https://developer.salesforce.com/docs/platform/object-reference/references/standard-objects/object-loginhistory.html
var PASSWORD=['oauthusernamepassword'];
var USER_AGENT=['oauthuseragent','oauthuseragentforhybridapps','oauthhybriduseragent','oauthuseragentwithidtoken','oauthuseragentidtoken'];
var SOAP=['soapapi','soapapilogin','soapapimobile','soapapiloginmobile','soapapinetworksportal','soapapiloginnetworksportal','soapapiportal','soapapiloginportal','soapapiselfservice','soapapiloginselfservice'];
var OTHER_KNOWN=['internalsalesforceauthentication','oauthclientcredentials','oauthdevice','oauthrefreshtoken','oauthrefreshtokenforhybridapps','oauthhybridrefreshtoken','oauthtokenexchange','oauthtokenexchangeforhybridapps','oauthhybridtokenexchange','oauthwebserver','oauthwebserverforhybridapps','oauthhybridwebserver','oauthotplogin','oauthjwtbearer','uipasswordreset','usernamepassworduilogin','uiusernamepassword'];
var KIND=Object.create(null);
PASSWORD.forEach(function(v){KIND[v]='password'});USER_AGENT.forEach(function(v){KIND[v]='useragent'});
SOAP.forEach(function(v){KIND[v]='soap'});OTHER_KNOWN.forEach(function(v){KIND[v]='other'});
// Login Types where a person signs in. Any other type with a blank subtype is reported, never assumed safe.
var HUMAN=['application','chattercommunitiesexternaluser','chattercommunityportalunpwd','chattercommunitiesexternaluserthirdpartysso','chattercommunitythirdpartysso','employeelogintocommunity','helpandtraining','lightninglogin','passwordlesslogin','passwordlessloginviapasskeys','passwordlessloginviapasskeysbeta','passwordlesspasskeylogin','customerserviceportal','portal','customerserviceportalthirdpartysso','portalthirdpartysso','partnerportal','prmportal','partnerportalthirdpartysso','prmportalthirdpartysso','samlidpinitiatedsso','saml','samlsfdcinitiatedsso','saml2','samlchattercommunitiesexternalusersso','samlchatternetworks','samlcustomerserviceportalsso','samlcspportal','samlpartnerportalsso','samlprmportal','samlsitesso','samlsite','selfservice','thirdpartysso'];
var SOAP_TYPES=['otherapexapi','otherapi','partnerproduct','partner'];

/* ---------- CSV, fed in pieces so a large file never sits in memory as one string ---------- */
function Parser(delim,onRow){this.d=delim;this.onRow=onRow;this.row=[];this.f='';this.q=false;this.started=false;this.pend=false;this.cr=false;this.bad=false}
Parser.prototype.push=function(s){
  var i=0,n=s.length,d=this.d,j,c;
  while(i<n){
    if(this.pend){ // a quote was just read inside a quoted field: is it an escaped quote or the end?
      this.pend=false;
      if(s[i]==='"'){this.f+='"';i++;continue}
      this.q=false;
      if(s[i]!==d&&s[i]!=='\n'&&s[i]!=='\r')this.bad=true; // text after a closing quote: a stray quote has shifted this row
      continue;
    }
    if(this.q){
      j=s.indexOf('"',i);
      if(j<0){this.f+=s.slice(i);return}
      this.f+=s.slice(i,j);i=j+1;this.pend=true;continue;
    }
    c=s[i];
    if(this.cr){this.cr=false;if(c==='\n'){i++;continue}}
    if(c==='"'&&!this.started){this.q=this.started=true;i++;continue}
    if(c===d){this.row.push(this.f);this.f='';this.started=false;i++;continue}
    if(c==='\n'||c==='\r'){this.cr=c==='\r';this.end();i++;continue}
    this.started=true;
    j=i+1;
    while(j<n){c=s[j];if(c===d||c==='\n'||c==='\r')break;j++}
    this.f+=s.slice(i,j);i=j;
  }
};
Parser.prototype.end=function(){
  this.row.push(this.f);var r=this.row,bad=this.bad;this.row=[];this.f='';this.started=this.bad=false;
  if(r.length>1||r[0].trim()!=='')this.onRow(r,bad);
};
Parser.prototype.finish=function(){
  var open=this.q&&!this.pend; // the file ended inside a quoted value
  this.pend=this.q=false;
  if(this.started||this.row.length||this.f)this.end();
  return open;
};

/* ---------- Dates: shown as they are when the day and month can't be told apart ---------- */
var MON={jan:1,feb:2,mar:3,apr:4,may:5,jun:6,jul:7,aug:8,sep:9,oct:10,nov:11,dec:12};
function ok(y,m,d){return y>=1999&&y<2100&&m>=1&&m<=12&&d>=1&&d<=31}
function clock(s){var m=/(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?(?:[.,]\d+)?\s*(?:([ap])\.?m\b\.?)?/i.exec(s);if(!m)return 0;var h=+m[1];if(m[4]){h=h%12+(/p/i.test(m[4])?12:0)}return h*3600+ +m[2]*60+(+m[3]||0)}
function parseDate(s){ // {k:'sure',v} or {k:'num',a,b,y,c} for 03/04/2026
  s=s.replace(/[\u00a0\u202f\u2009\u200e\u200f']/g,' ').trim();var m,y;
  if(/^\d{13}$/.test(s)||/^\d{10}$/.test(s)){y=+s/(s.length>10?1000:1);return y>915148800&&y<4102444800?{k:'sure',v:Math.floor(y)}:null}
  if((m=/^(\d{4})(\d\d)(\d\d)[T ]?(\d\d)(\d\d)(\d\d)?(?:\.\d+)?$/.exec(s)))return ok(+m[1],+m[2],+m[3])?{k:'sure',v:key(+m[1],+m[2],+m[3],+m[4]*3600+ +m[5]*60+(+m[6]||0))}:null;
  if((m=/^[a-z]{3,9},?\s+([a-z]{3})[a-z]*\s+(\d{1,2})\s+(\d{1,2}:\d{2}(?::\d{2})?.*?)\s+(\d{4})$/i.exec(s))&&(y=MON[m[1].toLowerCase()]))return ok(+m[4],y,+m[2])?{k:'sure',v:key(+m[4],y,+m[2],clock(m[3]))}:null; // Wed Dec 23 05:01:22 PST 2026
  if((m=/^[a-z]{3,9}\.?,?\s+(\d.*)$/i.exec(s))&&!MON[s.slice(0,3).toLowerCase()])s=m[1]; // a weekday in front
  if((m=/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})(.*)$/.exec(s)))return ok(+m[1],+m[2],+m[3])?{k:'sure',v:key(+m[1],+m[2],+m[3],clock(m[4]))}:null;
  if((m=/^(\d{1,2})[-\/.]\s?(\d{1,2})[-\/.]\s?(\d{4}|\d{2})\b(.*)$/.exec(s))){y=+m[3];if(y<100)y+=2000;return ok(y,1,1)&&+m[1]>0&&+m[2]>0&&+m[1]<32&&+m[2]<32&&(+m[1]<13||+m[2]<13)?{k:'num',a:+m[1],b:+m[2],y:y,c:clock(m[4])}:null}
  if((m=/^(?:[a-z]{3,9},?\s+)?([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})(.*)$/i.exec(s))&&(y=MON[m[1].toLowerCase()]))return ok(+m[3],y,+m[2])?{k:'sure',v:key(+m[3],y,+m[2],clock(m[4]))}:null;
  if((m=/^(\d{1,2})[-\s.]+([a-z]{3})[a-z]*\.?[-\s,]+(\d{4})(.*)$/i.exec(s))&&(y=MON[m[2].toLowerCase()]))return ok(+m[3],y,+m[1])?{k:'sure',v:key(+m[3],y,+m[1],clock(m[4]))}:null;
  return null;
}
function key(y,m,d,c){return Date.UTC(y,m-1,d)/1000+c}
function Span(){this.lo=[Infinity,Infinity];this.hi=[-Infinity,-Infinity];this.raw=['','']}
// Track the newest and oldest date under both readings (month first, day first); the whole file decides which one is right.
Span.prototype.add=function(p,raw){
  if(!p)return;
  for(var o=0;o<2;o++){
    var mo=o?p.b:p.a,da=o?p.a:p.b;
    var v=p.k==='sure'?p.v:mo<13?key(p.y,mo,da,p.c):null;if(v===null)continue;
    if(v>this.hi[o]){this.hi[o]=v;this.raw[o]=raw}
    if(v<this.lo[o])this.lo[o]=v;
  }
};

/* ---------- Reading the rows ---------- */
function CheckError(code,extra){this.code=code;this.extra=extra||null;this.isCheckError=true}

function Checker(delim){
  this.delim=delim;
  this.head=null;this.rows=0;this.damaged=0;this.groups=new Map();this.unknown=new Map();this.unsure=new Map();this.jwt=new Set();
  this.appLogins=0;this.classified=0;this.dayFirst=false;this.monthFirst=false;this.numeric=false;this.badDates=0;this.span=new Span();
  this.lead=[];this.unclosed=false;
}
function columnsOf(row){
  var c={},hits=0,seen={};
  row.forEach(function(h,i){
    var n=norm(h.split('.').pop());
    for(var k in COLUMNS)if(c[k]===undefined&&COLUMNS[k].indexOf(n)>=0){c[k]=i;if(!seen[n]){seen[n]=1;hits++}}
  });
  // "Login Time (PST)" and the like: take the first heading that starts the same way
  if(c.time===undefined)row.forEach(function(h,i){if(c.time===undefined&&/^(login(date)?time|logindate)/.test(norm(h.split('.').pop()))){c.time=i;hits++}});
  return{c:c,hits:hits,n:row.length};
}
Checker.prototype.row=function(r,bad){
  if(!this.head){ // some exports put a title or "sep=;" above the column names
    var h=columnsOf(r);
    if(h.hits>=2||h.c.subtype!==undefined){this.head=h;this.header=r;this.lead=null;return}
    this.lead.push(r.slice(0,40));
    if(this.lead.length>25)throw new CheckError('notlogin');
    return;
  }
  // a value holding a line break and several separators is really two rows joined by a stray quote
  var d=this.delim;if(!bad&&r.some(function(v){return v.indexOf('\n')>=0&&v.split(d).length>3}))bad=true;
  if(bad){this.damaged++;return}
  if(r.length!==this.head.n){
    // a trailing separator is harmless; anything else means the values may sit under the wrong column
    if(!(r.length===this.head.n+1&&r[r.length-1].trim()==='')){this.damaged++;return}
  }
  this.rows++;
  var c=this.head.c,get=function(k){return c[k]===undefined?'':r[c[k]].trim()};
  var raw=get('time'),date=raw?parseDate(raw):null;
  if(date){if(date.k==='num'){this.numeric=true;if(date.a>12)this.dayFirst=true;if(date.b>12)this.monthFirst=true}}else if(raw){this.badDates++;if(!this.badDate)this.badDate=raw.slice(0,60)}
  this.span.add(date,raw);
  var type=norm(get('type')),sub=norm(get('subtype')),api=norm(get('apiType')),app=get('app'),kind=sub?KIND[sub]:undefined;
  var human=HUMAN.indexOf(type)>=0,isApp=(kind&&kind!=='other')||sub.indexOf('oauth')===0||!(human||(get('type')===''&&kind));
  if(isApp)this.appLogins++;
  if(!get('subtype')){
    // No subtype. Salesforce's other signs of SOAP login(): these login types, a SOAP API type, and Application "N/A"
    if(SOAP_TYPES.indexOf(type)>=0&&api.indexOf('soap')===0&&(norm(app)==='na'||app===''))kind='soap';
    else if(human)return;
    else{ // kept per app and user: see settleBlanks
      var uk=(app||'(blank)')+'\u0000'+(get('user')||get('userId')),un=this.unsure.get(uk);
      if(!un)this.unsure.set(uk,un={app:app||'(blank)',user:get('user')||get('userId'),n:0,span:new Span()});
      un.n++;un.span.add(date,raw);return;
    }
  }else if(sub==='oauthjwtbearer')this.jwt.add((app||'(blank)')+'\u0000'+(get('user')||get('userId')));
  if(get('subtype')&&!kind){bump(this.unknown,get('subtype'));return}
  if(kind&&get('subtype'))this.classified++;
  if(kind==='other')return;
  var user=get('user')||get('userId'),k=kind+'\u0000'+app+'\u0000'+user,g=this.groups.get(k);
  if(!g){g={kind:kind,app:app,user:user,userIsId:!get('user')&&!!user,n:0,ok:0,failed:0,blocked:0,noStatus:0,span:new Span(),okSpan:new Span(),offSpan:new Span(),inactive:0,fails:new Map(),ips:new Map(),vers:new Map(),methods:new Map()};this.groups.set(k,g)}
  g.n++;g.span.add(date,raw);
  var st=get('status'),s=norm(st);
  if(!s)g.noStatus++;else if(s==='success'){g.ok++;g.okSpan.add(date,raw)}else{if(/flowdisabled$/.test(s))g.blocked++;else g.failed++;if(s==='userisinactive'){g.inactive++;g.offSpan.add(date,raw)}bump(g.fails,st)}
  if(get('ip'))bump(g.ips,get('ip'));
  if(get('apiVersion')&&norm(get('apiVersion'))!=='na')bump(g.vers,get('apiVersion'));
  if(get('subtype'))bump(g.methods,get('subtype'));
};
function bump(m,k){if(m.size<5000||m.has(k))m.set(k,(m.get(k)||0)+1)}
function top(m){return Array.from(m).sort(function(a,b){return b[1]-a[1]}).map(function(e){return{name:e[0],n:e[1]}})}

Checker.prototype.result=function(){
  if(!this.head)throw new CheckError(this.lead.length?'notlogin':'empty');
  var c=this.head.c;
  if(c.subtype===undefined&&(this.header.some(function(h){return /^(eventtype|loginkey|requestid|runtime)$/.test(norm(h))})))throw new CheckError('eventlog');
  if(c.subtype===undefined&&c.type===undefined&&c.app===undefined)throw new CheckError('notlogin');
  if(!this.rows)throw new CheckError(this.damaged||this.unclosed?'damaged':'headersonly');
  var amb=this.numeric&&this.dayFirst===this.monthFirst,o=this.dayFirst&&!this.monthFirst?1:0;
  function day(s){return s.hi[o]===-Infinity?null:amb?{raw:s.raw[o]}:{t:s.hi[o]}}
  var groups=Array.from(this.groups.values()).map(function(g){
    return{kind:g.kind,app:g.app,user:g.user,userIsId:g.userIsId,n:g.n,ok:g.ok,failed:g.failed,blocked:g.blocked,noStatus:g.noStatus,last:day(g.span),lastOk:day(g.okSpan),lastOff:day(g.offSpan),inactive:g.inactive,sort:g.span.hi[o],fails:top(g.fails).slice(0,3),ips:top(g.ips),versions:top(g.vers).map(function(v){return v.name}),methods:top(g.methods).map(function(v){return v.name})};
  });
  var newest=amb||this.span.hi[o]===-Infinity?null:this.span.hi[o];
  groups.forEach(function(g){g.state=stateOf(g,newest)});
  var missing=[];
  [['subtype','Login Subtype'],['app','Application'],['status','Status'],['time','Login Time']].forEach(function(x){if(c[x[0]]===undefined)missing.push(x[1])});
  if(c.user===undefined&&c.userId===undefined)missing.push('Username');

  var pairs=groups.slice().sort(rank),apps=byApp(groups,newest).sort(rank),feb=apps.filter(function(g){return g.kind!=='soap'}),soap=apps.filter(function(g){return g.kind==='soap'});
  // Salesforce hasn't always labelled the JWT bearer flow, so older rows can be blank. When the same app and user
  // is labelled "OAuth JWT Bearer" elsewhere in the file and never uses a retiring login, its blank rows are that flow.
  var jwt=this.jwt,risky=new Set(groups.map(function(g){return(g.app||'(blank)')+'\u0000'+g.user})),blank=new Map();
  this.unsure.forEach(function(u,k){if(jwt.has(k)&&!risky.has(k))return;var a=blank.get(u.app);if(!a)blank.set(u.app,a={name:u.app,n:0,sort:-Infinity,last:null});a.n+=u.n;if(u.span.hi[o]>a.sort||!a.last){a.sort=u.span.hi[o];a.last=day(u.span)}});
  var unknown=top(this.unknown),unsure=Array.from(blank.values()).sort(function(a,b){return b.n-a.n}),sum=function(a){return a.reduce(function(t,x){return t+x.n},0)};
  // "clear" is only for a file that really could have shown a problem
  var why=[];
  if(c.subtype===undefined)why.push('nosubtype');
  else if(!this.classified)why.push(unknown.length?'unreadable':'blanksubtype');
  else if(unsure.length)why.push('someblank');
  if(c.subtype!==undefined&&this.classified&&unknown.length)why.push('unknown');
  if(!this.appLogins&&!unknown.length&&!unsure.length)why.push('noapps');
  if(this.damaged)why.push('damaged');
  if(this.unclosed)why.push('cut');
  var span=this.span.hi[o]===-Infinity||amb?null:{from:this.span.lo[o],to:this.span.hi[o]};
  var is=function(s){return function(g){return g.state===s}};
  // the headline goes to the most urgent true statement; "blocked" only when nothing else is open
  var live=is('live'),own=function(g){return g.own};
  var verdict=feb.some(function(g){return live(g)&&!own(g)})?'feb':soap.some(live)?'soap':why.length?'unsure':feb.some(function(g){return live(g)&&own(g)})?'mobile':apps.some(is('quiet'))?'quiet':!apps.length?'clear':apps.every(is('blocked'))?'blocked':'failing';
  return{verdict:verdict,why:why,feb:feb,soap:soap,pairs:pairs,rows:this.rows,damaged:this.damaged,missing:missing,unknown:unknown.slice(0,20),unknownRows:sum(unknown),unsure:unsure.slice(0,50),unsureRows:sum(unsure),appLogins:this.appLogins,span:span,ambiguousDates:amb,badDates:this.badDates,badDate:newest===null?this.badDate||'':'',undated:newest===null};
};

var QUIET=60*86400; // no login that worked for this long before the newest login in the file
// live: got in lately, or the file has no dates to say otherwise. quiet: got in once, but not lately.
// stopped: got in until its user was deactivated. failing: never got in. blocked: the org has switched this login off.
function stateOf(g,newest){
  if(g.noStatus&&!g.ok)return'live';
  if(!g.ok)return g.blocked===g.n?'blocked':'failing';
  if(g.lastOk&&g.lastOk.t&&newest!==null&&!g.noStatus){
    if(g.lastOff&&g.lastOff.t>g.lastOk.t)return'stopped';
    if(newest-g.lastOk.t>QUIET)return'quiet';
  }
  return'live';
}
function rank(a,b){var o={live:0,quiet:1,stopped:2,failing:3,blocked:4},k=function(g){return g.kind==='soap'?1:0};return k(a)-k(b)||o[a.state]-o[b.state]||b.n-a.n||(a.app<b.app?-1:1)}
// One line per app, however many people use it. Without an app name ("N/A" for SOAP), the user is the only thing that tells two apart.
// Salesforce's own mobile apps, by the names Login History gives them. Exact names only: a vendor may put "Salesforce" in its app's name too.
var OWN=/^(salesforce|salesforcea|fieldservice|salesforcefieldservice|salesforcemobile)(for)?(ios|android)$|^salesforcea$/;
function byApp(groups,newest){
  var m=new Map();
  groups.forEach(function(g){
    var na=norm(g.app)==='na'||!g.app,k=g.kind+'\u0000'+g.app+(na?'\u0000'+g.user:''),a=m.get(k);
    if(!a){m.set(k,a=Object.assign({},g,{users:[],ips:[],fails:[],versions:[],methods:[],lastOk:null,lastOff:null}));['n','ok','failed','blocked','noStatus','inactive'].forEach(function(x){a[x]=0});a.sort=-Infinity}
    ['n','ok','failed','blocked','noStatus','inactive'].forEach(function(x){a[x]+=g[x]});
    ['lastOk','lastOff'].forEach(function(x){if(g[x]&&(!a[x]||(g[x].t||0)>(a[x].t||0)))a[x]=g[x]});
    if(g.sort>a.sort||!a.last){a.sort=g.sort;a.last=g.last}
    a.users.push({name:g.user,n:g.n});(a.states=a.states||[]).push(g.state);a.userIsId=a.userIsId||g.userIsId;
    ['ips','fails','versions','methods'].forEach(function(x){a[x].push(g[x])});
  });
  var list=Array.from(m.values()).map(function(a){
    a.users.sort(function(x,y){return y.n-x.n});
    ['ips','fails'].forEach(function(x){var t=new Map();a[x].forEach(function(l){l.forEach(function(e){t.set(e.name,(t.get(e.name)||0)+e.n)})});a[x]=top(t)});
    ['versions','methods'].forEach(function(x){a[x]=Array.from(new Set([].concat.apply([],a[x])))});
    // an app is as alive as its most alive user
    a.state=['live','quiet','stopped','failing','blocked'].find(function(s){return a.states.indexOf(s)>=0});
    a.own=a.kind==='useragent'&&OWN.test(norm(a.app));return a;
  });
  // "Browser" isn't an app: it's a sign-in page. If the same person used Salesforce's mobile app from the same address, it is most likely that app's page.
  list.forEach(function(a){
    if(norm(a.app)!=='browser')return;a.browser=true;
    var names=new Set(a.users.map(function(u){return u.name})),ips=new Set(a.ips.map(function(x){return x.name}));
    var match=list.filter(function(x){return x.own&&!x.browser&&x.users.some(function(u){return u.name&&names.has(u.name)})&&x.ips.some(function(i){return ips.has(i.name)})});
    var covered=new Set();match.forEach(function(x){x.users.forEach(function(u){covered.add(u.name)})});
    if(match.length&&a.users.every(function(u){return covered.has(u.name)})){a.own=true;a.pageOf=match[0].app}
  });
  return list;
}

/* ---------- Files: plain or gzip, UTF-8 / UTF-16 / Windows-1252 ---------- */
var MAX=1.5e9; // stop a file that unpacks to something absurd
function guessDelimiter(text){
  var lines=text.split(/\r\n|\n|\r/).slice(0,30),best=',',score=-1;
  [',',';','\t','|'].forEach(function(d){
    lines.forEach(function(l){var p=[],x=new Parser(d,function(r){p=r});x.push(l);x.finish();var h=p.length?columnsOf(p).hits:0;if(h>score){score=h;best=d}});
  });
  return best;
}
async function checkFile(file,onProgress,encoding){
  if(!file.size)throw new CheckError('empty');
  var b=new Uint8Array(await file.slice(0,4).arrayBuffer());
  if(b[0]===0x50&&b[1]===0x4b)throw new CheckError('zip');
  if(b[0]===0xd0&&b[1]===0xcf)throw new CheckError('excel');
  if(b[0]===0x25&&b[1]===0x50&&b[2]===0x44)throw new CheckError('notlogin');
  var gz=b[0]===0x1f&&b[1]===0x8b;
  if(gz&&typeof DecompressionStream==='undefined')throw new CheckError('nogzip');
  var rd=(gz?file.stream().pipeThrough(new DecompressionStream('gzip')):file.stream()).getReader();
  var check=new Checker(','),parser=null,dec=null,held='',total=0,seen=0,first=true,part,text;
  function feed(t){
    if(parser){parser.push(t);return}
    held+=t;if(held.length>65536)start();
  }
  function start(){var d=guessDelimiter(held),h=held;held='';if(!h.trim())return;check.delim=d;parser=new Parser(d,function(r,bad){check.row(r,bad)});parser.push(h)}
  try{
    while(true){
      try{part=await rd.read()}catch(e){throw new CheckError(gz?'badgzip':'unreadable')}
      if(part.done)break;
      var u=part.value;if(!u.length)continue;
      if(first){first=false;dec=new TextDecoder(encoding||(u[0]===0xff&&u[1]===0xfe?'utf-16le':u[0]===0xfe&&u[1]===0xff?'utf-16be':'utf-8'),{fatal:!encoding})}
      total+=u.length;if(total>MAX)throw new CheckError('toobig');
      try{text=dec.decode(u,{stream:true})}catch(e){rd.cancel().catch(function(){});return checkFile(file,onProgress,'windows-1252')}
      feed(text);
      if(onProgress&&total-seen>4e6){seen=total;onProgress(check.rows);if(typeof document!=='undefined')await new Promise(function(r){setTimeout(r)})}
    }
    if(dec){try{text=dec.decode()}catch(e){return checkFile(file,onProgress,'windows-1252')}if(text)feed(text)}
    if(!parser)start();
    if(!parser)throw new CheckError('empty');
    check.unclosed=parser.finish();
  }catch(e){rd.cancel().catch(function(){});throw e}
  return check.result();
}

/* ---------- Findings as a CSV that a spreadsheet can't run as formulas ---------- */
function cell(v){v=String(v==null?'':v);if(/^[\s\u0000-\u001f]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/.test(v)||/^[\t\r\n]/.test(v))v="'"+v;return'"'+v.replace(/"/g,'""')+'"'}
function toCsv(rows){return'\uFEFF'+rows.map(function(r){return r.map(cell).join(',')}).join('\r\n')+'\r\n'}

root.LoginCheck={checkFile:checkFile,toCsv:toCsv,parseDate:parseDate,CheckError:CheckError};
if(typeof module!=='undefined'&&module.exports)module.exports=root.LoginCheck;

/* ---------- Worker ---------- */
if(typeof document==='undefined'&&typeof importScripts==='function'){
  root.onmessage=function(e){
    var id=e.data.id;
    checkFile(e.data.file,function(n){root.postMessage({id:id,progress:n})}).then(
      function(r){root.postMessage({id:id,result:r})},
      function(x){root.postMessage({id:id,error:x&&x.isCheckError?x.code:'unexpected'})});
  };
}
})(typeof self!=='undefined'?self:globalThis);
