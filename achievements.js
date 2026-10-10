'use strict';
const { ItemView, Notice } = require('obsidian');

const VIEW_TYPE = 'habit-radar-achievements-graph';
const COL = { common:'#8b93a3', rare:'#2bb3c6', epic:'#8a5cff', legend:'#e0a92a' };
const RAD = { common:8, rare:10, epic:12, legend:15 };
const INT = { common:0, rare:1, epic:2, legend:3 };
const KICK = { common:'Achievement Unlocked', rare:'Rare', epic:'Epic', legend:'Legendary' };
const MOTION = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const SOUND = true;

// Snapshot contract — build this at the check-in call site from Habit Radar's own state:
//   { level, totalChecks, maxStreak, maxNonNegStreak, fullHouseStreak, perfectMonth,
//     waterBonusDays, streakRestored, srBacklogCleared,
//     habits:[{name,streak}], nonNegotiables:[{streak}] }
const REGISTRY = [
  { id:'first-light', label:'First Light', desc:'Your first check-in', rarity:'common', branch:'root', tier:0, requires:[], check:s=>s.totalChecks>=1 },
  { id:'kindling', label:'Kindling', desc:'7-day streak on any habit', rarity:'common', branch:'con', tier:1, requires:['first-light'], check:s=>s.maxStreak>=7 },
  { id:'on-fire', label:'On Fire', desc:'30-day streak on any habit', rarity:'rare', branch:'con', tier:2, requires:['kindling'], check:s=>s.maxStreak>=30 },
  { id:'relentless', label:'Relentless', desc:'100-day streak on any habit', rarity:'epic', branch:'con', tier:3, requires:['on-fire'], check:s=>s.maxStreak>=100 },
  { id:'unbreakable', label:'Unbreakable', desc:'365-day streak on any habit', rarity:'legend', branch:'con', tier:4, requires:['relentless'], check:s=>s.maxStreak>=365 },
  { id:'perfect-storm', label:'Perfect Storm', desc:'Every habit at a 30-day streak at once', rarity:'legend', branch:'con', tier:3, requires:['on-fire'], check:s=>s.habits&&s.habits.length>0&&s.habits.every(h=>h.streak>=30) },
  { id:'apprentice', label:'Apprentice', desc:'Reach level 10', rarity:'common', branch:'mas', tier:1, requires:['first-light'], check:s=>s.level>=10 },
  { id:'seasoned', label:'Seasoned', desc:'Reach level 25', rarity:'rare', branch:'mas', tier:2, requires:['apprentice'], check:s=>s.level>=25 },
  { id:'veteran', label:'Veteran', desc:'Reach level 50', rarity:'epic', branch:'mas', tier:3, requires:['seasoned'], check:s=>s.level>=50 },
  { id:'ascendant', label:'Ascendant', desc:'Reach level 100', rarity:'legend', branch:'mas', tier:4, requires:['veteran'], check:s=>s.level>=100 },
  { id:'dabbler', label:'Dabbler', desc:'Track 5 habits', rarity:'common', branch:'bre', tier:1, requires:['first-light'], check:s=>s.habits&&s.habits.length>=5 },
  { id:'well-rounded', label:'Well-Rounded', desc:'8 habits, each on a 7-day streak', rarity:'rare', branch:'bre', tier:2, requires:['dabbler'], check:s=>s.habits&&s.habits.length>=8&&s.habits.every(h=>h.streak>=7) },
  { id:'full-house', label:'Full House', desc:'Every habit completed daily, 30 days running', rarity:'epic', branch:'bre', tier:3, requires:['well-rounded'], check:s=>s.fullHouseStreak>=30 },
  { id:'grand-slam', label:'Grand Slam', desc:'A perfect calendar month, no gaps', rarity:'legend', branch:'bre', tier:4, requires:['full-house'], check:s=>s.perfectMonth===true },
  { id:'line-sand', label:'Line in the Sand', desc:'Set your first non-negotiable', rarity:'common', branch:'dis', tier:1, requires:['first-light'], check:s=>s.nonNegotiables&&s.nonNegotiables.length>=1 },
  { id:'iron-month', label:'Iron Month', desc:'All non-negotiables held 30 days', rarity:'rare', branch:'dis', tier:2, requires:['line-sand'], check:s=>s.nonNegotiables&&s.nonNegotiables.length>0&&s.nonNegotiables.every(n=>n.streak>=30) },
  { id:'immovable', label:'Immovable', desc:'180-day non-negotiable streak', rarity:'epic', branch:'dis', tier:3, requires:['iron-month'], check:s=>s.maxNonNegStreak>=180 },
  { id:'sworn', label:'Sworn', desc:'365 days, no non-negotiable missed', rarity:'legend', branch:'dis', tier:4, requires:['immovable'], check:s=>s.nonNegotiables&&s.nonNegotiables.length>0&&s.nonNegotiables.every(n=>n.streak>=365) },
  { id:'scribe', label:'Scribe', desc:'Attach your first reflection note to a habit', rarity:'common', branch:'vau', tier:1, requires:['first-light'], check:(s,v)=>v.reflectionNotes>=1 },
  { id:'chronicler', label:'Chronicler', desc:'30-day daily-note streak', rarity:'rare', branch:'vau', tier:2, requires:['scribe'], check:(s,v)=>v.dailyNoteStreak>=30 },
  { id:'cartographer', label:'Cartographer', desc:'100 internal links across the vault', rarity:'rare', branch:'vau', tier:1, requires:['first-light'], check:(s,v)=>v.links>=100 },
  { id:'loremaster', label:'Loremaster', desc:'50 habit-reflection notes written', rarity:'epic', branch:'vau', tier:2, requires:['cartographer'], check:(s,v)=>v.reflectionNotes>=50 },
  { id:'magnum-opus', label:'Magnum Opus', desc:'250,000 words across the vault', rarity:'legend', branch:'vau', tier:3, requires:['loremaster'], check:(s,v)=>v.words>=250000 },
  { id:'hydrated', label:'Hydrated', desc:'Water-intake bonus hit 30 days', rarity:'rare', branch:'hid', tier:1, requires:['first-light'], hidden:true, check:s=>s.waterBonusDays>=30 },
  { id:'phoenix', label:'Phoenix', desc:'Restore a broken streak within the grace window', rarity:'rare', branch:'hid', tier:1, requires:['first-light'], hidden:true, check:s=>s.streakRestored===true },
  { id:'total-recall', label:'Total Recall', desc:'Clear a spaced-repetition review backlog', rarity:'rare', branch:'hid', tier:1, requires:['first-light'], hidden:true, check:s=>s.srBacklogCleared===true },
  { id:'completionist', label:'Completionist', desc:'Unlock every other achievement', rarity:'legend', branch:'hid', tier:4, requires:['unbreakable','ascendant','grand-slam','sworn','magnum-opus'], hidden:true, check:null }
];
const ANG = { con:-Math.PI/2, mas:-Math.PI/6, bre:Math.PI/6, dis:Math.PI/2, vau:5*Math.PI/6, hid:7*Math.PI/6, root:0 };
const ICON = {
  common:'<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/></svg>',
  rare:'<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3c1 4 5 5 5 9a5 5 0 0 1-10 0c0-2 1-3 2-4 .5 1.5 1.5 2 3-1z"/></svg>',
  epic:'<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.7 5.5 6 .9-4.3 4.2 1 6L12 17l-5.4 2.6 1-6L3.3 9.4l6-.9z"/></svg>',
  legend:'<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 4h8v5a4 4 0 0 1-8 0z"/><path d="M8 6H5v1a3 3 0 0 0 3 3M16 6h3v1a3 3 0 0 1-3 3"/><path d="M10 14h4M9 20h6M12 14v6"/></svg>'
};
function hexA(h,a){const n=parseInt(h.slice(1),16);return 'rgba('+(n>>16&255)+','+(n>>8&255)+','+(n&255)+','+a+')';}

const CSS = `
.hra-wrap{position:fixed;top:0;left:50%;transform:translateX(-50%);z-index:9999;width:360px;max-width:calc(100vw - 32px);display:flex;flex-direction:column;align-items:center;gap:10px;padding-top:16px;pointer-events:none}
.hra-toast{position:relative;overflow:hidden;display:flex;align-items:center;gap:12px;width:100%;padding:12px 14px;color:var(--text-normal);background:var(--background-secondary);border:1px solid var(--background-modifier-border);border-radius:16px;box-shadow:0 12px 40px rgba(0,0,0,.28),0 2px 8px rgba(0,0,0,.16),inset 0 0 0 1px var(--rc-glow);transform:translateY(-170%)}
.hra-toast.in{animation:hraIn .55s cubic-bezier(.2,1.35,.4,1) forwards}
.hra-toast.out{animation:hraOut .35s ease-in forwards}
@keyframes hraIn{from{transform:translateY(-170%);opacity:.2}to{transform:translateY(0);opacity:1}}
@keyframes hraOut{to{transform:translateY(-170%);opacity:0}}
.hra-toast::after{content:"";position:absolute;top:0;left:-70%;width:50%;height:100%;pointer-events:none;background:linear-gradient(105deg,transparent,rgba(255,255,255,.18),transparent);transform:skewX(-18deg)}
.hra-toast.in::after{animation:hraSheen 1s ease-in .35s}
@keyframes hraSheen{from{left:-70%}to{left:140%}}
.hra-ico{flex:0 0 auto;width:44px;height:44px;border-radius:12px;display:grid;place-items:center;background:var(--rc);box-shadow:0 3px 10px var(--rc-glow)}
.hra-ico svg{width:24px;height:24px}
.hra-txt{min-width:0;flex:1}
.hra-kicker{font-size:11px;font-weight:600;letter-spacing:.4px;text-transform:uppercase;color:var(--rc);margin-bottom:2px}
.hra-name{font-size:14px;font-weight:600;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hra-desc{font-size:12px;color:var(--text-muted);line-height:1.35;margin-top:2px}
.hra-fx{position:fixed;inset:0;pointer-events:none;z-index:9998;overflow:hidden}
.hra-wave{position:absolute;border-radius:50%;transform:translate(-50%,-50%);pointer-events:none;-webkit-mask:radial-gradient(circle,transparent 50%,#000 57%,#000 82%,transparent 87%);mask:radial-gradient(circle,transparent 50%,#000 57%,#000 82%,transparent 87%)}
.hra-graph-view{padding:0 !important;position:relative;overflow:hidden}
.hra-graph-view svg{width:100%;height:100%;display:block;cursor:grab;background:var(--background-primary)}
.hra-graph-view svg.drag{cursor:grabbing}
.hra-graph-view line{stroke:var(--background-modifier-border)}
.hra-graph-view line.on{stroke:var(--text-faint)}
.hra-graph-view text{fill:var(--text-muted);font-size:11px;text-anchor:middle;pointer-events:none;user-select:none}
.hra-graph-view circle{cursor:pointer}
.hra-legend{position:absolute;bottom:10px;left:12px;display:flex;gap:12px;font-size:12px;color:var(--text-muted);pointer-events:none}
.hra-legend i{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:5px;vertical-align:middle}
`;

// ---- audio (original bell fanfare) ----
function impulse(ac,dur,decay){const n=ac.sampleRate*dur,b=ac.createBuffer(2,n,ac.sampleRate);for(let ch=0;ch<2;ch++){const d=b.getChannelData(ch);for(let i=0;i<n;i++)d[i]=(Math.random()*2-1)*Math.pow(1-i/n,decay);}return b;}
function bell(ac,freq,t0,dur,peak){const o=ac.createOscillator(),m=ac.createOscillator(),mg=ac.createGain(),g=ac.createGain();o.type='sine';o.frequency.value=freq;m.type='sine';m.frequency.value=freq*2.01;mg.gain.value=freq*1.5;m.connect(mg).connect(o.frequency);g.gain.setValueAtTime(.0001,t0);g.gain.exponentialRampToValueAtTime(peak,t0+.006);g.gain.exponentialRampToValueAtTime(.0001,t0+dur);o.connect(g).connect(ac.master);o.start(t0);m.start(t0);o.stop(t0+dur+.02);m.stop(t0+dur+.02);}
function tone(ac,freq,t0,dur,peak,type){const o=ac.createOscillator(),g=ac.createGain();o.type=type||'triangle';o.frequency.value=freq;g.gain.setValueAtTime(.0001,t0);g.gain.exponentialRampToValueAtTime(peak,t0+.02);g.gain.exponentialRampToValueAtTime(.0001,t0+dur);o.connect(g).connect(ac.master);o.start(t0);o.stop(t0+dur+.02);}
function noise(ac,t0,dur,peak,hp){const src=ac.createBufferSource(),b=ac.createBuffer(1,ac.sampleRate*dur,ac.sampleRate),d=b.getChannelData(0);for(let i=0;i<d.length;i++)d[i]=(Math.random()*2-1)*(1-i/d.length);src.buffer=b;const f=ac.createBiquadFilter();f.type='highpass';f.frequency.value=hp||4000;const g=ac.createGain();g.gain.setValueAtTime(peak,t0);g.gain.exponentialRampToValueAtTime(.0001,t0+dur);src.connect(f).connect(g).connect(ac.master);src.start(t0);src.stop(t0+dur);}
const NOTE = {C2:65.41,C3:130.81,C4:261.63,E4:329.63,G4:392,C5:523.25,G5:783.99,C6:1046.5,E6:1318.51,G6:1567.98,C7:2093};

class AchievementGraphView extends ItemView {
  constructor(leaf, ach){ super(leaf); this.ach = ach; }
  getViewType(){ return VIEW_TYPE; }
  getDisplayText(){ return 'Achievements'; }
  getIcon(){ return 'trophy'; }
  async onOpen(){ this.build(); }
  async onClose(){ if(this.raf) cancelAnimationFrame(this.raf); }
  refresh(){ if(this.paint) this.paint(); }
  build(){
    const host=this.contentEl; host.empty(); host.addClass('hra-graph-view');
    const svg=host.createSvg('svg'), g=svg.createSvg('g');
    const legend=host.createDiv('hra-legend');
    ['common','rare','epic','legend'].forEach(r=>{const s=legend.createSpan();const swatch=s.createEl('i');swatch.style.background=COL[r];s.appendText(r[0].toUpperCase()+r.slice(1));});
    const CX=440,CY=330;
    const nodes=REGISTRY.map(a=>{const ang=ANG[a.branch]+(Math.random()-.5)*.5,r=a.tier*98;return {a,x:CX+Math.cos(ang)*r+(Math.random()-.5)*20,y:CY+Math.sin(ang)*r+(Math.random()-.5)*20,vx:0,vy:0,fx:null,fy:null};});
    const map={}; nodes.forEach(n=>map[n.a.id]=n);
    const links=[]; nodes.forEach(n=>n.a.requires.forEach(p=>{if(map[p])links.push({s:map[p],t:n});}));
    const lineEls=links.map(()=>g.createSvg('line'));
    const nodeEls=nodes.map(n=>{
      const c=g.createSvg('circle'); c.setAttr('r',RAD[n.a.rarity]);
      const t=g.createSvg('text');
      c.addEventListener('pointerdown',e=>this.startDrag(e,n));
      c.addEventListener('click',()=>{if(!this.moved){const u=this.ach.isUnlocked(n.a.id);new Notice((u?'\u2713 ':'\uD83D\uDD12 ')+n.a.label+' \u2014 '+(n.a.hidden&&!u?'hidden':n.a.desc));}});
      return {c,t,n};
    });
    let tx=0,ty=0,scale=1;
    const applyView=()=>g.setAttr('transform',`translate(${tx},${ty}) scale(${scale})`);
    const toWorld=(cx,cy)=>({x:(cx-tx)/scale,y:(cy-ty)/scale});
    this.paint=()=>{
      links.forEach((l,i)=>lineEls[i].toggleClass('on',this.ach.isUnlocked(l.s.a.id)&&this.ach.isUnlocked(l.t.a.id)));
      nodeEls.forEach(({c,t,n})=>{const u=this.ach.isUnlocked(n.a.id),col=COL[n.a.rarity];
        t.setText(n.a.hidden&&!u?'???':n.a.label);
        if(u){c.setAttr('fill',col);c.setAttr('stroke',col);c.setAttr('stroke-width',2);c.removeAttribute('stroke-dasharray');c.style.filter=`drop-shadow(0 0 6px ${col}aa)`;}
        else{c.setAttr('fill','var(--background-modifier-border)');c.setAttr('stroke','var(--text-faint)');c.setAttr('stroke-width',1.5);c.setAttr('stroke-dasharray','3 3');c.style.filter='none';}});
    };
    const render=()=>{
      links.forEach((l,i)=>{const e=lineEls[i];e.setAttr('x1',l.s.x);e.setAttr('y1',l.s.y);e.setAttr('x2',l.t.x);e.setAttr('y2',l.t.y);});
      nodeEls.forEach(({c,t,n})=>{c.setAttr('cx',n.x);c.setAttr('cy',n.y);t.setAttr('x',n.x);t.setAttr('y',n.y+RAD[n.a.rarity]+13);});
    };
    const tick=()=>{
      for(let i=0;i<nodes.length;i++)for(let j=i+1;j<nodes.length;j++){const a=nodes[i],b=nodes[j];let dx=a.x-b.x,dy=a.y-b.y,d2=dx*dx+dy*dy||.01,d=Math.sqrt(d2);const f=4200/d2;dx/=d;dy/=d;a.vx+=dx*f;a.vy+=dy*f;b.vx-=dx*f;b.vy-=dy*f;}
      links.forEach(l=>{let dx=l.t.x-l.s.x,dy=l.t.y-l.s.y,d=Math.hypot(dx,dy)||.01;const f=(d-96)*.02;dx/=d;dy/=d;l.s.vx+=dx*f;l.s.vy+=dy*f;l.t.vx-=dx*f;l.t.vy-=dy*f;});
      nodes.forEach(n=>{n.vx+=(CX-n.x)*.004;n.vy+=(CY-n.y)*.004;if(n.fx!=null){n.x=n.fx;n.y=n.fy;n.vx=n.vy=0;}else{n.vx*=.86;n.vy*=.86;n.x+=n.vx;n.y+=n.vy;}});
      render(); this.raf=requestAnimationFrame(tick);
    };
    this.startDrag=(e,n)=>{e.stopPropagation();this.dragN=n;this.moved=false;n.fx=n.x;n.fy=n.y;svg.setPointerCapture(e.pointerId);};
    svg.addEventListener('pointerdown',e=>{if(this.dragN)return;this.panning=true;this.px=e.clientX;this.py=e.clientY;svg.addClass('drag');});
    svg.addEventListener('pointermove',e=>{if(this.dragN){this.moved=true;const p=toWorld(e.clientX,e.clientY);this.dragN.fx=p.x;this.dragN.fy=p.y;}else if(this.panning){tx+=e.clientX-this.px;ty+=e.clientY-this.py;this.px=e.clientX;this.py=e.clientY;applyView();}});
    window.addEventListener('pointerup',()=>{if(this.dragN){this.dragN.fx=this.dragN.fy=null;this.dragN=null;setTimeout(()=>this.moved=false,0);}this.panning=false;svg.removeClass('drag');});
    svg.addEventListener('wheel',e=>{e.preventDefault();const f=e.deltaY<0?1.1:1/1.1;const w=toWorld(e.clientX,e.clientY);scale*=f;tx=e.clientX-w.x*scale;ty=e.clientY-w.y*scale;applyView();},{passive:false});
    const fit=()=>{const W=host.clientWidth||800,H=host.clientHeight||600;scale=Math.min(W,H)/900;tx=W/2-CX*scale;ty=H/2-CY*scale;applyView();};
    this.registerEvent(this.app.workspace.on('resize',fit));
    requestAnimationFrame(()=>{fit();this.paint();render();tick();});
  }
}

class Achievements {
  constructor(plugin){ this.plugin=plugin; this.app=plugin.app; this.unlocked={}; this.queue=[]; this.busy=false; }

  async load(){
    await this.readStore();
    this.styleEl=document.head.createEl('style',{text:CSS});
    this.fx=document.body.createDiv('hra-fx');
    this.wrap=document.body.createDiv('hra-wrap');
    this.plugin.registerView(VIEW_TYPE, leaf=>new AchievementGraphView(leaf,this));
    this.plugin.addRibbonIcon('trophy','Achievement graph',()=>this.openGraph());
    this.plugin.addCommand({id:'open-achievement-graph',name:'Open achievement graph',callback:()=>this.openGraph()});
    this.plugin.addCommand({id:'recheck-achievements',name:'Re-check achievements now',callback:async()=>{try{const s=this.plugin.buildAchievementSnapshot?await this.plugin.buildAchievementSnapshot():{};await this.evaluate(s);}catch(e){console.error('[HabitRadar] achievement recheck failed:',e);new Notice('Habit Radar: could not re-check achievements. See the developer console for details.');}}});
    ['create','modify','delete','rename'].forEach(event=>{
      this.plugin.registerEvent(this.app.vault.on(event,()=>{this._vaultSnapshot=null;}));
    });
  }
  unload(){
    this.app.workspace.detachLeavesOfType(VIEW_TYPE);
    if(this.styleEl)this.styleEl.remove();
    if(this.fx)this.fx.remove();
    if(this.wrap)this.wrap.remove();
    if(this.audio){try{this.audio.close();}catch(error){console.error('[HabitRadar] unable to close achievement audio context:',error);}}
  }

  storePath(){ return `${this.plugin.manifest.dir || this.plugin.manifest.id}/achievements.json`; }
  async readStore(){
    const path=this.storePath(), adapter=this.app.vault.adapter;
    if(!(await adapter.exists(path))){this.unlocked={};return;}
    const parsed=JSON.parse(await adapter.read(path));
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)
      ||!parsed.unlocked||typeof parsed.unlocked!=='object'||Array.isArray(parsed.unlocked)){
      throw new Error('Invalid achievements store shape.');
    }
    const known=new Set(REGISTRY.map(a=>a.id));
    this.unlocked=Object.fromEntries(Object.entries(parsed.unlocked)
      .filter(([id,value])=>known.has(id)&&!!value));
  }
  async writeStore(){ await this.app.vault.adapter.write(this.storePath(),JSON.stringify({unlocked:this.unlocked})); }
  isUnlocked(id){ return !!this.unlocked[id]; }
  refreshViews(){ this.app.workspace.getLeavesOfType(VIEW_TYPE).forEach(l=>l.view.refresh&&l.view.refresh()); }

  async openGraph(){
    const w=this.app.workspace; let leaf=w.getLeavesOfType(VIEW_TYPE)[0];
    if(!leaf){ leaf=w.getLeaf(true); await leaf.setViewState({type:VIEW_TYPE,active:true}); }
    w.revealLeaf(leaf);
  }

  readVault(){
    if(!this._vaultSnapshot){
      this._vaultSnapshot=this._readVaultSnapshot().catch(error=>{
        this._vaultSnapshot=null;
        throw error;
      });
    }
    return this._vaultSnapshot;
  }
  async _readVaultSnapshot(){
    const md=this.app.vault.getMarkdownFiles(), cache=this.app.metadataCache;
    let links=0,words=0;
    const contents=await Promise.all(md.map(file=>this.app.vault.cachedRead(file)));
    md.forEach((file,index)=>{
      const metadata=cache.getFileCache(file);
      if(metadata?.links)links+=metadata.links.length;
      words+=contents[index].match(/\S+/g)?.length||0;
    });
    return {
      notes:md.length,
      links,
      words,
      dailyNoteStreak:this.dailyNoteStreak(md),
      reflectionNotes:0,
    };
  }
  dailyNoteStreak(md){
    const set=new Set(md.map(f=>f.basename).filter(n=>/^\d{4}-\d{2}-\d{2}$/.test(n)));
    let streak=0;
    const date=new Date();
    const d=new Date(date.getFullYear(),date.getMonth(),date.getDate());
    for(;;){
      const key=`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
      if(!set.has(key))break;
      streak++;
      d.setDate(d.getDate()-1);
    }
    return streak;
  }

  _match(a,s,v){ return a.id==='completionist'?REGISTRY.every(x=>x.id==='completionist'||this.isUnlocked(x.id)):(a.check?!!a.check(s,v):false); }

  async evaluate(s,v){
    s=s||{}; v=v||await this.readVault(); const now=[];
    for(const a of REGISTRY){
      if(this.isUnlocked(a.id))continue;
      if(a.requires.length&&!a.requires.every(r=>this.isUnlocked(r)))continue;
      if(this._match(a,s,v)){ this.unlocked[a.id]=Date.now(); now.push(a); }
    }
    if(now.length){
      try{await this.writeStore();}
      catch(error){now.forEach(a=>delete this.unlocked[a.id]);throw error;}
      this.refreshViews(); now.forEach(a=>this.enqueue(a));
    }
    return now;
  }

  async backfill(s,v){
    s=s||{}; v=v||await this.readVault(); let changed=false, pass=true;
    const previous={...this.unlocked};
    while(pass){ pass=false;
      for(const a of REGISTRY){
        if(this.isUnlocked(a.id))continue;
        if(a.requires.length&&!a.requires.every(r=>this.isUnlocked(r)))continue;
        if(this._match(a,s,v)){ this.unlocked[a.id]=Date.now(); changed=true; pass=true; }
      }
    }
    if(changed){
      try{await this.writeStore();}
      catch(error){this.unlocked=previous;throw error;}
    }
    this.refreshViews();
  }

  enqueue(a){ this.queue.push(a); if(!this.busy) this.next(); }
  next(){ const a=this.queue.shift(); if(!a){this.busy=false;return;} this.busy=true; this.toast(a); setTimeout(()=>this.next(),900); }

  toast(a){
    const col=COL[a.rarity], intensity=INT[a.rarity];
    const el=document.createElement('div'); el.className='hra-toast in';
    el.style.setProperty('--rc',col); el.style.setProperty('--rc-glow',hexA(col,.5));
    el.innerHTML=`<div class="hra-ico">${ICON[a.rarity]}</div><div class="hra-txt"><div class="hra-kicker">${KICK[a.rarity]}</div><div class="hra-name">${a.label}</div><div class="hra-desc">${a.desc}</div></div>`;
    this.wrap.appendChild(el);
    if(SOUND) this.sound(intensity);
    if(MOTION) this.wave(el,col,intensity);
    setTimeout(()=>{el.classList.remove('in');el.classList.add('out');setTimeout(()=>el.remove(),360);},4800);
  }

  wave(el,col,intensity){
    const wr=this.wrap.getBoundingClientRect();
    const cx=wr.left+el.offsetLeft+el.offsetWidth/2, cy=wr.top+el.offsetTop+el.offsetHeight/2;
    let far=0; [[0,0],[innerWidth,0],[0,innerHeight],[innerWidth,innerHeight]].forEach(([x,y])=>{far=Math.max(far,Math.hypot(x-cx,y-cy));});
    const dia=(far+60)*2;
    const w=document.createElement('div'); w.className='hra-wave'; w.style.left=cx+'px'; w.style.top=cy+'px';
    w.style.background=`radial-gradient(circle, ${hexA(col,0)} 54%, ${hexA(col,.22)} 61%, rgba(255,255,255,.36) 68%, ${hexA(col,.26)} 75%, ${hexA(col,0)} 80%)`;
    this.fx.appendChild(w);
    const dur=1100+intensity*120;
    w.animate([{width:'0px',height:'0px',opacity:0},{opacity:1,offset:.1},{opacity:.9,offset:.85},{width:dia+'px',height:dia+'px',opacity:0}],{duration:dur,easing:'cubic-bezier(.22,.7,.3,1)'}).onfinish=()=>w.remove();
  }

  ac(){
    if(!this.audio){
      const A=new (window.AudioContext||window.webkitAudioContext)();
      A.reverb=A.createConvolver(); A.reverb.buffer=impulse(A,3.0,2.2);
      A.wet=A.createGain(); A.wet.gain.value=.4;
      A.comp=A.createDynamicsCompressor(); A.comp.threshold.value=-14; A.comp.knee.value=22; A.comp.ratio.value=4; A.comp.attack.value=.003; A.comp.release.value=.25;
      A.master=A.createGain(); A.master.gain.value=.5;
      A.master.connect(A.comp); A.master.connect(A.reverb); A.reverb.connect(A.wet).connect(A.comp); A.comp.connect(A.destination);
      this.audio=A;
    }
    if(this.audio.state==='suspended') this.audio.resume();
    return this.audio;
  }
  sound(intensity){
    const ac=this.ac(), t=ac.currentTime+.02;
    tone(ac,NOTE.C2,t,2.6,.22,'triangle'); tone(ac,NOTE.C3,t,2.2,.12,'sine');
    [NOTE.C4,NOTE.E4,NOTE.G4,NOTE.C5].forEach(f=>bell(ac,f,t,2.4,.15)); bell(ac,NOTE.C6,t,2.0,.1);
    noise(ac,t,.55,.16,3200);
    bell(ac,NOTE.G5,t+.14,1.4,.14); bell(ac,NOTE.C6,t+.22,1.4,.14);
    if(intensity>=1) bell(ac,NOTE.E6,t+.30,1.3,.13);
    if(intensity>=2) bell(ac,NOTE.G6,t+.38,1.2,.12);
    if(intensity>=3){ bell(ac,NOTE.C7,t+.46,1.2,.11); noise(ac,t+.02,.9,.07,7000); }
  }
}

module.exports = { Achievements, VIEW_TYPE };
