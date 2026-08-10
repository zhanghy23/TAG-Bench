const WORLD_WIDTH = 3200;
const WORLD_HEIGHT = 2400;
const VIEW_WIDTH = 800;
const VIEW_HEIGHT = 600;

type GameState = 'MENU' | 'PLAYING' | 'PAUSED' | 'GAME_OVER' | 'STATISTICS' | 'CREDITS' | 'CONFIRM';

interface Vector2 { x: number; y: number; }
interface Entity { id: number; x: number; y: number; radius: number; }
interface Hero extends Entity { angle: number; vx: number; vy: number; life: number; maxLife: number; fireTimer: number; hitTimer: number; }
interface Bullet extends Entity { vx: number; vy: number; damage: number; pierce: number; hits: number[]; color: string; }
interface Enemy extends Entity { vx: number; vy: number; life: number; maxLife: number; speed: number; type: string; color: string; behavior: string; targetX: number; targetY: number; orbitAngle: number; orbitDir: number; grow: number; spawnTimer: number; splits: boolean; stealth: number; }
interface PowerUp extends Entity { type: string; color: string; vx: number; vy: number; life: number; }
interface Particle { x: number; y: number; vx: number; vy: number; life: number; maxLife: number; color: string; size: number; }
interface Explosion { x: number; y: number; radius: number; maxRadius: number; life: number; color: string; }
interface PopupText { x: number; y: number; text: string; life: number; color: string; vy: number; }
interface ActivePowerUp { type: string; remaining: number; max: number; }
interface SavedStats { bestScore: number; highestLevel: number; roundsPlayed: number; totalKills: number; totalBullets: number; totalPowerups: number; totalTime: number; muted: boolean; autofire: boolean; }

const canvas = document.getElementById('game') as HTMLCanvasElement;
const ctx = canvas.getContext('2d')!;

let gameState: GameState = 'MENU';
let lastTime = 0;
let deltaTime = 0;
let cameraX = WORLD_WIDTH/2 - VIEW_WIDTH/2;
let cameraY = WORLD_HEIGHT/2 - VIEW_HEIGHT/2;
let shakeX = 0, shakeY = 0, shakeAmount = 0;

let hero: Hero;
let bullets: Bullet[] = [];
let enemies: Enemy[] = [];
let powerups: PowerUp[] = [];
let particles: Particle[] = [];
let explosions: Explosion[] = [];
let popups: PopupText[] = [];
let activePowerups: ActivePowerUp[] = [];

let score = 0;
let level = 1;
let kills = 0;
let bulletsFired = 0;
let powerupsCollected = 0;
let runTime = 0;
let levelProgress = 0;
let levelTarget = 10;
let entityId = 0;
let spawnTimer = 0;
let levelAnnounceTimer = 0;
let instructionTimer = 4;
let confirmCallback: (()=>void)|null = null;
let confirmText = '';
let stats: SavedStats;

const keys: Record<string, boolean> = {};
let mouseX = VIEW_WIDTH/2, mouseY = VIEW_HEIGHT/2;
let mouseDown = false;

const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
let audioCtx: AudioContext | null = null;

function initAudio() { if (!audioCtx) audioCtx = new AudioCtx(); }
function playSound(freq: number, duration: number, vol: number, type: OscillatorType = 'square') {
  if (!audioCtx || stats.muted) return;
  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.connect(gain); gain.connect(audioCtx.destination);
  osc.type = type;
  osc.frequency.value = freq * (0.95 + Math.random()*0.1);
  gain.gain.setValueAtTime(0, audioCtx.currentTime);
  gain.gain.linearRampToValueAtTime(vol*0.3, audioCtx.currentTime + 0.005);
  gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + duration);
  osc.start();
  osc.stop(audioCtx.currentTime + duration);
}
const playClick = () => playSound(880, 0.04, 0.6);
const playHover = () => playSound(440, 0.03, 0.2);
const playShoot = () => playSound(660, 0.05, 0.25);
const playShootAlt = () => playSound(880, 0.04, 0.2);
const playHit = () => playSound(220, 0.07, 0.3, 'sawtooth');
const playExplosion = () => playSound(110, 0.15, 0.4, 'sawtooth');
const playLevelUp = () => { playSound(523,0.1,0.3); setTimeout(()=>playSound(659,0.1,0.3),100); setTimeout(()=>playSound(784,0.15,0.4),200); };
const playPickup = () => playSound(988, 0.08, 0.3);
const playDamage = () => playSound(150, 0.1, 0.35, 'sawtooth');
const playDeath = () => playSound(80, 0.4, 0.5, 'sawtooth');

function loadStats(): SavedStats {
  try {
    const s = localStorage.getItem('neonArenaStats');
    if (s) return JSON.parse(s);
  } catch(e) {}
  return { bestScore:0, highestLevel:0, roundsPlayed:0, totalKills:0, totalBullets:0, totalPowerups:0, totalTime:0, muted:false, autofire:false };
}
function saveStats() { localStorage.setItem('neonArenaStats', JSON.stringify(stats)); }

function resetRun() {
  hero = { id:0, x:WORLD_WIDTH/2, y:WORLD_HEIGHT/2, radius:14, angle:0, vx:0, vy:0, life:100, maxLife:100, fireTimer:0, hitTimer:0 };
  bullets = []; enemies = []; powerups = []; particles = []; explosions = []; popups = []; activePowerups = [];
  score = 0; level = 1; kills = 0; bulletsFired = 0; powerupsCollected = 0; runTime = 0; levelProgress = 0; levelTarget = 10;
  cameraX = hero.x - VIEW_WIDTH/2; cameraY = hero.y - VIEW_HEIGHT/2;
  spawnTimer = 0; levelAnnounceTimer = 2.5; instructionTimer = 5;
  shakeAmount = 0;
}

function startGame() {
  initAudio();
  resetRun();
  gameState = 'PLAYING';
  playLevelUp();
}

function addParticle(x: number, y: number, color: string, count: number, speed: number) {
  for (let i=0; i<count; i++) {
    const a = Math.random()*Math.PI*2;
    const s = Math.random()*speed;
    particles.push({ x, y, vx:Math.cos(a)*s, vy:Math.sin(a)*s, life:0.5+Math.random()*0.7, maxLife:1.2, color, size:2+Math.random()*3 });
  }
}

function addExplosion(x: number, y: number, color: string, radius: number) {
  explosions.push({ x, y, radius:0, maxRadius: radius, life:1, color });
  addParticle(x, y, color, 12, 120);
  shakeAmount = Math.min(shakeAmount + 6, 12);
}

function addPopup(x: number, y: number, text: string, color: string) {
  popups.push({ x, y, text, life:1.5, color, vy: -40 });
}

function spawnEnemy() {
  const side = Math.floor(Math.random()*4);
  let x = 0, y = 0;
  if (side === 0) { x = Math.random()*WORLD_WIDTH; y = -40; }
  else if (side === 1) { x = WORLD_WIDTH + 40; y = Math.random()*WORLD_HEIGHT; }
  else if (side === 2) { x = Math.random()*WORLD_WIDTH; y = WORLD_HEIGHT + 40; }
  else { x = -40; y = Math.random()*WORLD_HEIGHT; }

  const types: {type:string, color:string, life:number, speed:number, radius:number, behavior:string, splits:boolean, grow:boolean, spawner:boolean, stealth:boolean}[] = [
    {type:'normal', color:'#f0f', life:20, speed:55, radius:12, behavior:'straight', splits:false, grow:false, spawner:false, stealth:false},
  ];
  if (level >= 2) types.push({type:'hunter', color:'#ff0', life:30, speed:45, radius:14, behavior:'home', splits:false, grow:false, spawner:false, stealth:false});
  if (level >= 3) types.push({type:'fast', color:'#0ff', life:10, speed:110, radius:8, behavior:'straight', splits:false, grow:false, spawner:false, stealth:false});
  if (level >= 4) types.push({type:'big', color:'#f80', life:80, speed:25, radius:24, behavior:'home', splits:false, grow:false, spawner:false, stealth:false});
  if (level >= 5) types.push({type:'splitter', color:'#0f0', life:40, speed:40, radius:18, behavior:'waver', splits:true, grow:false, spawner:false, stealth:false});
  if (level >= 6) types.push({type:'grower', color:'#f00', life:50, speed:35, radius:10, behavior:'home', splits:false, grow:true, spawner:false, stealth:false});
  if (level >= 7) types.push({type:'orbiter', color:'#f08', life:35, speed:60, radius:14, behavior:'orbit', splits:false, grow:false, spawner:false, stealth:false});
  if (level >= 8) types.push({type:'stealth', color:'#888', life:25, speed:70, radius:12, behavior:'home', splits:false, grow:false, spawner:false, stealth:true});
  if (level >= 9) types.push({type:'spawner', color:'#8f0', life:70, speed:20, radius:22, behavior:'wander', splits:false, grow:false, spawner:true, stealth:false});
  if (level >= 10) types.push({type:'drifter', color:'#80f', life:15, speed:90, radius:9, behavior:'random', splits:false, grow:false, spawner:false, stealth:false});

  const t = types[Math.floor(Math.random()*types.length)];
  const ml = Math.ceil(t.life * (1 + Math.max(0, level - 10)*0.15));
  const sp = t.speed * (1 + Math.max(0, level - 10)*0.04);

  enemies.push({
    id: entityId++, x, y, radius: t.radius, vx:0, vy:0, life:ml, maxLife:ml, speed:sp, type:t.type, color:t.color,
    behavior: t.behavior, targetX:hero.x, targetY:hero.y, orbitAngle:Math.random()*Math.PI*2, orbitDir: Math.random()>0.5 ? 1 : -1,
    grow: t.grow ? 0 : 1, spawnTimer: 3, splits: t.splits, stealth: t.stealth ? 0.3 : 1
  });
}

function spawnPowerup(x: number, y: number) {
  const types = [
    {type:'slow', color:'#08f'},
    {type:'fastshot', color:'#ff0'},
    {type:'tripleshot', color:'#f80'},
    {type:'pierce', color:'#0f8'},
  ];
  if (hero.life < hero.maxLife * 0.75) types.push({type:'health', color:'#0f0'});
  const t = types[Math.floor(Math.random()*types.length)];
  const a = Math.random()*Math.PI*2;
  const s = 15 + Math.random()*25;
  powerups.push({ id:entityId++, x, y, radius:14, type:t.type, color:t.color, vx:Math.cos(a)*s, vy:Math.sin(a)*s, life:12 });
}

function fireBullet() {
  if (hero.fireTimer > 0) return;
  const rate = hasPowerup('fastshot') ? 0.07 : 0.14;
  hero.fireTimer = rate;
  const bSpeed = hasPowerup('fastshot') ? 750 : 550;
  const pierce = hasPowerup('pierce') ? 3 : 0;
  const color = hasPowerup('pierce') ? '#0f8' : '#0ff';

  const fire = (angle: number) => {
    bullets.push({ id:entityId++, x: hero.x + Math.cos(angle)*22, y: hero.y + Math.sin(angle)*22, radius:3,
      vx: Math.cos(angle)*bSpeed, vy: Math.sin(angle)*bSpeed, damage:10, pierce, hits:[], color });
    bulletsFired++;
  };

  if (hasPowerup('tripleshot')) {
    fire(hero.angle - 0.18); fire(hero.angle); fire(hero.angle + 0.18);
    playShootAlt();
  } else {
    fire(hero.angle);
    playShoot();
  }
  hero.hitTimer = 0.06;
}

function hasPowerup(type: string): boolean { return activePowerups.some(p => p.type === type && p.remaining > 0); }

function activatePowerup(type: string) {
  const existing = activePowerups.find(p => p.type === type);
  if (existing) { existing.remaining = 8; existing.max = 8; }
  else activePowerups.push({ type, remaining:8, max:8 });
}

function gameOver() {
  playDeath();
  shakeAmount = 20;
  addExplosion(hero.x, hero.y, '#f00', 80);

  setTimeout(() => {
    gameState = 'GAME_OVER';
    stats.roundsPlayed++;
    if (score > stats.bestScore) stats.bestScore = score;
    if (level > stats.highestLevel) stats.highestLevel = level;
    stats.totalKills += kills;
    stats.totalBullets += bulletsFired;
    stats.totalPowerups += powerupsCollected;
    stats.totalTime += runTime;
    saveStats();
  }, 1200);
}

function update(dt: number) {
  if (gameState !== 'PLAYING') return;
  dt = Math.min(dt, 0.05);
  runTime += dt;

  const mx = (keys['ArrowRight'] || keys['KeyD'] ? 1 : 0) - (keys['ArrowLeft'] || keys['KeyA'] ? 1 : 0);
  const my = (keys['ArrowDown'] || keys['KeyS'] ? 1 : 0) - (keys['ArrowUp'] || keys['KeyW'] ? 1 : 0);
  const mlen = Math.sqrt(mx*mx + my*my) || 1;
  const speed = 220;
  hero.vx = (mx/mlen) * speed;
  hero.vy = (my/mlen) * speed;
  hero.x += hero.vx * dt;
  hero.y += hero.vy * dt;
  hero.x = Math.max(hero.radius, Math.min(WORLD_WIDTH - hero.radius, hero.x));
  hero.y = Math.max(hero.radius, Math.min(WORLD_HEIGHT - hero.radius, hero.y));

  const wx = mouseX + cameraX, wy = mouseY + cameraY;
  hero.angle = Math.atan2(wy - hero.y, wx - hero.x);
  hero.fireTimer -= dt;
  hero.hitTimer -= dt;

  if (stats.autofire || mouseDown) fireBullet();

  const targetCamX = hero.x - VIEW_WIDTH/2;
  const targetCamY = hero.y - VIEW_HEIGHT/2;
  cameraX += (targetCamX - cameraX) * 4 * dt;
  cameraY += (targetCamY - cameraY) * 4 * dt;
  cameraX = Math.max(0, Math.min(WORLD_WIDTH - VIEW_WIDTH, cameraX));
  cameraY = Math.max(0, Math.min(WORLD_HEIGHT - VIEW_HEIGHT, cameraY));

  shakeAmount *= 0.88;
  shakeX = (Math.random()-0.5) * shakeAmount;
  shakeY = (Math.random()-0.5) * shakeAmount;

  levelAnnounceTimer -= dt;
  instructionTimer -= dt;

  for (let i = bullets.length-1; i >=0; i--) {
    const b = bullets[i];
    b.x += b.vx * dt; b.y += b.vy * dt;
    if (b.x < 0 || b.x > WORLD_WIDTH || b.y <0 || b.y > WORLD_HEIGHT) { bullets.splice(i,1); continue; }
    for (let j = enemies.length-1; j >=0; j--) {
      const e = enemies[j];
      if (b.hits.includes(e.id)) continue;
      const dx = b.x - e.x, dy = b.y - e.y, d = Math.sqrt(dx*dx + dy*dy);
      if (d < b.radius + e.radius) {
        e.life -= b.damage;
        b.hits.push(e.id);
        playHit();
        addParticle(b.x, b.y, e.color, 4, 60);
        if (b.pierce <= 0) { bullets.splice(i,1); break; }
        else if (b.hits.length > 3) { bullets.splice(i,1); break; }
      }
    }
  }

  const slowMult = hasPowerup('slow') ? 0.35 : 1;
  let damageTimer = 0;
  for (let i = enemies.length-1; i >=0; i--) {
    const e = enemies[i];
    if (e.grow < 1 && e.radius < 32) { e.radius += 8*dt; e.grow += dt*0.25; }
    e.stealth = Math.min(1, e.stealth + dt*0.15);

    if (e.behavior === 'straight') { e.vx = (hero.x - e.x)*0.02; e.vy = (hero.y - e.y)*0.02; }
    else if (e.behavior === 'home') { const dx = hero.x - e.x, dy = hero.y - e.y, d = Math.sqrt(dx*dx+dy*dy)||1; e.vx = dx/d * e.speed; e.vy = dy/d * e.speed; }
    else if (e.behavior === 'waver') { const dx = hero.x - e.x + Math.sin(runTime*7)*80, dy = hero.y - e.y + Math.cos(runTime*5)*80, d=Math.sqrt(dx*dx+dy*dy)||1; e.vx=dx/d*e.speed; e.vy=dy/d*e.speed; }
    else if (e.behavior === 'orbit') { e.orbitAngle += e.orbitDir * 1.2 * dt; const dist = 180; e.vx = (hero.x + Math.cos(e.orbitAngle)*dist - e.x) * 2; e.vy = (hero.y + Math.sin(e.orbitAngle)*dist - e.y)*2; }
    else if (e.behavior === 'wander') { const dx = e.targetX - e.x, dy = e.targetY - e.y, d=Math.sqrt(dx*dx+dy*dy); if (d < 20) { e.targetX = 100 + Math.random()*(WORLD_WIDTH-200); e.targetY = 100 + Math.random()*(WORLD_HEIGHT-200); } e.vx = dx/d * e.speed; e.vy = dy/d * e.speed; }
    else if (e.behavior === 'random') { if (Math.random() < 0.02) { const a = Math.random()*Math.PI*2; e.vx = Math.cos(a)*e.speed; e.vy = Math.sin(a)*e.speed; } }

    const m = Math.sqrt(e.vx*e.vx + e.vy*e.vy) || 1;
    e.vx = e.vx / m * e.speed * slowMult;
    e.vy = e.vy / m * e.speed * slowMult;
    e.x += e.vx * dt; e.y += e.vy * dt;

    if (e.spawnTimer > 0) e.spawnTimer -= dt;
    if (e.behavior !== 'wander' && e.spawnTimer <= 0 && Math.random() < 0.0015 * dt * 60) {
      const ne:Enemy = { ...e, id:entityId++, life:15, maxLife:15, radius:10, speed:70, type:'minion', color:e.color, behavior:'home', spawnTimer:999, splits:false };
      enemies.push(ne);
      e.spawnTimer = 2.5;
    }

    const dx = hero.x - e.x, dy = hero.y - e.y, d = Math.sqrt(dx*dx + dy*dy);
    if (d < hero.radius + e.radius && e.x > cameraX-50 && e.x < cameraX+VIEW_WIDTH+50 && e.y > cameraY-50 && e.y < cameraY+VIEW_HEIGHT+50) {
      if (damageTimer <= 0) { playDamage(); damageTimer = 0.15; hero.life -= 7; shakeAmount = Math.min(shakeAmount + 4, 10); addParticle(hero.x, hero.y, '#f00', 5, 50); }
    }

    if (e.life <= 0) {
      score += Math.floor(e.maxLife * 2);
      kills++;
      levelProgress++;
      addExplosion(e.x, e.y, e.color, e.radius*3);
      playExplosion();
      if (e.splits) {
        for (let k=0; k<4; k++) { const a = k * Math.PI/2; const se:Enemy = { ...e, id:entityId++, x: e.x + Math.cos(a)*25, y: e.y + Math.sin(a)*25, radius:8, life:12, maxLife:12, speed: e.speed * 1.4, splits:false, color: e.color, behavior:'straight' }; enemies.push(se); }
      }
      if (Math.random() < 0.18) spawnPowerup(e.x, e.y);
      enemies.splice(i,1);
      if (levelProgress >= levelTarget) {
        level++; levelProgress = 0; levelTarget = Math.floor(levelTarget * 1.18);
        levelAnnounceTimer = 2.2;
        playLevelUp();
        addParticle(cameraX + VIEW_WIDTH - 70, cameraY + 78, '#0f0', 20, 100);
      }
    }
  }

  for (let i = powerups.length-1; i >=0; i--) {
    const p = powerups[i];
    p.life -= dt;
    p.vx *= 0.97; p.vy *= 0.97;
    p.x += p.vx * dt; p.y += p.vy * dt;
    if (p.life <=0 || p.x < -50 || p.x > WORLD_WIDTH+50 || p.y < -50 || p.y > WORLD_HEIGHT+50) { powerups.splice(i,1); continue; }
    const dx = hero.x - p.x, dy = hero.y - p.y, d = Math.sqrt(dx*dx + dy*dy);
    if (d < hero.radius + p.radius) {
      powerupsCollected++;
      playPickup();
      addParticle(p.x, p.y, p.color, 10, 80);
      if (p.type === 'health') hero.life = Math.min(hero.maxLife, hero.life + 35);
      else activatePowerup(p.type);
      powerups.splice(i,1);
    }
  }

  for (let i = activePowerups.length-1; i >=0; i--) { activePowerups[i].remaining -= dt; if (activePowerups[i].remaining <= 0) activePowerups.splice(i,1); }

  for (let i = particles.length-1; i >=0; i--) { const p = particles[i]; p.life -= dt; p.x += p.vx*dt; p.y += p.vy*dt; p.vx *= 0.94; p.vy *= 0.94; if (p.life <= 0) particles.splice(i,1); }
  for (let i = explosions.length-1; i >=0; i--) { const e = explosions[i]; e.life -= dt; e.radius += e.maxRadius * 2 * dt; if (e.life <=0) explosions.splice(i,1); }
  for (let i = popups.length-1; i >=0; i--) { const p = popups[i]; p.life -= dt; p.y += p.vy * dt; if (p.life <=0) popups.splice(i,1); }

  spawnTimer -= dt;
  const spawnRate = Math.max(0.25, 1.4 - level * 0.07);
  if (spawnTimer <= 0) { spawnEnemy(); spawnTimer = spawnRate; }

  if (hero.life <= 0) gameOver();
}

function render() {
  ctx.save();
  ctx.translate(shakeX, shakeY);

  ctx.fillStyle = '#070810';
  ctx.fillRect(0, 0, VIEW_WIDTH, VIEW_HEIGHT);

  ctx.save();
  ctx.translate(-cameraX, -cameraY);

  ctx.strokeStyle = '#111828';
  ctx.lineWidth = 1;
  const gridSize = 64;
  for (let x = Math.floor(cameraX/gridSize)*gridSize; x < cameraX+VIEW_WIDTH; x += gridSize) { ctx.beginPath(); ctx.moveTo(x, cameraY); ctx.lineTo(x, cameraY+VIEW_HEIGHT); ctx.stroke(); }
  for (let y = Math.floor(cameraY/gridSize)*gridSize; y < cameraY+VIEW_HEIGHT; y += gridSize) { ctx.beginPath(); ctx.moveTo(cameraX, y); ctx.lineTo(cameraX+VIEW_WIDTH, y); ctx.stroke(); }

  ctx.fillStyle = '#fff1';
  for (let i=0; i<80; i++) { const sx = (i*137.5) % WORLD_WIDTH, sy = (i*197.3) % WORLD_HEIGHT; if (sx > cameraX-10 && sx < cameraX+VIEW_WIDTH+10 && sy > cameraY-10 && sy < cameraY+VIEW_HEIGHT+10) ctx.fillRect(sx, sy, 1, 1); }

  for (const e of explosions) {
    const g = ctx.createRadialGradient(e.x, e.y, 0, e.x, e.y, e.radius);
    g.addColorStop(0, e.color + Math.floor(e.life*120).toString(16).padStart(2,'0'));
    g.addColorStop(1, e.color + '00');
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(e.x, e.y, e.radius, 0, Math.PI*2); ctx.fill();
  }

  for (const p of powerups) {
    ctx.fillStyle = p.color + 'cc';
    ctx.strokeStyle = p.color;
    ctx.lineWidth = 2;
    ctx.fillRect(p.x - 14, p.y -10, 28, 20);
    ctx.strokeRect(p.x -14, p.y -10, 28, 20);
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 10px monospace';
    ctx.textAlign = 'center';
    ctx.fillText(p.type.toUpperCase(), p.x, p.y + 4);
  }

  for (const e of enemies) {
    if (e.x < cameraX - 60 || e.x > cameraX + VIEW_WIDTH + 60 || e.y < cameraY -60 || e.y > cameraY + VIEW_HEIGHT +60) continue;
    ctx.globalAlpha = e.stealth;
    ctx.fillStyle = e.color + '40';
    ctx.beginPath(); ctx.arc(e.x, e.y, e.radius+4, 0, Math.PI*2); ctx.fill();
    ctx.fillStyle = e.color;
    ctx.beginPath(); ctx.arc(e.x, e.y, e.radius, 0, Math.PI*2); ctx.fill();
    if (e.life < e.maxLife) {
      ctx.fillStyle = '#000a'; ctx.fillRect(e.x - e.radius, e.y - e.radius - 10, e.radius*2, 5);
      ctx.fillStyle = '#0f0'; ctx.fillRect(e.x - e.radius, e.y - e.radius -10, e.radius*2*(e.life/e.maxLife), 5);
    }
    ctx.globalAlpha = 1;
  }

  for (const b of bullets) {
    const a = Math.atan2(b.vy, b.vx);
    ctx.strokeStyle = b.color;
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(b.x - Math.cos(a)*8, b.y - Math.sin(a)*8); ctx.lineTo(b.x + Math.cos(a)*8, b.y + Math.sin(a)*8); ctx.stroke();
  }

  for (const p of particles) {
    ctx.globalAlpha = p.life / p.maxLife;
    ctx.fillStyle = p.color;
    ctx.fillRect(p.x - p.size/2, p.y - p.size/2, p.size, p.size);
  }
  ctx.globalAlpha = 1;

  if (hero.life > 0) {
    const hc = hero.hitTimer > 0 ? '#fff' : '#0ff';
    ctx.save();
    ctx.translate(hero.x, hero.y);
    ctx.rotate(hero.angle);
    ctx.fillStyle = hc + '40';
    ctx.beginPath(); ctx.moveTo(24, 0); ctx.lineTo(-14, -14); ctx.lineTo(-8, 0); ctx.lineTo(-14, 14); ctx.closePath(); ctx.fill();
    ctx.fillStyle = hc;
    ctx.beginPath(); ctx.moveTo(18, 0); ctx.lineTo(-10, -10); ctx.lineTo(-5, 0); ctx.lineTo(-10, 10); ctx.closePath(); ctx.fill();
    ctx.restore();
  }

  ctx.restore();

  const vignette = ctx.createRadialGradient(VIEW_WIDTH/2, VIEW_HEIGHT/2, 0, VIEW_WIDTH/2, VIEW_HEIGHT/2, VIEW_HEIGHT/2);
  vignette.addColorStop(0, 'transparent');
  vignette.addColorStop(1, '#000a');
  ctx.fillStyle = vignette;
  ctx.fillRect(0,0,VIEW_WIDTH,VIEW_HEIGHT);

  if (hasPowerup('slow')) { ctx.fillStyle = '#08f22'; ctx.fillRect(0,0,VIEW_WIDTH,VIEW_HEIGHT); }

  ctx.fillStyle = '#fffc';
  ctx.font = 'bold 18px monospace';
  ctx.textAlign = 'left';
  ctx.fillText(`SCORE ${String(score).padStart(6,'0')}`, 16, 30);
  ctx.fillText(`LEVEL ${String(level).padStart(2,'0')}`, 16, 54);
  ctx.fillText(`BEST  ${String(Math.max(stats.bestScore, score)).padStart(6,'0')}`, 16, 78);

  ctx.fillStyle = '#111'; ctx.fillRect(16, 92, 140, 10);
  const lf = hero.life / hero.maxLife;
  ctx.fillStyle = `rgb(${Math.floor(255*(1-lf))},${Math.floor(200*lf)},30)`;
  ctx.fillRect(16, 92, 140 * lf, 10);
  ctx.strokeStyle = '#fff4'; ctx.lineWidth = 1; ctx.strokeRect(16, 92, 140, 10);
  ctx.fillStyle = '#fff8'; ctx.font = '10px monospace'; ctx.fillText('LIFE', 18, 101);

  ctx.fillStyle = '#111'; ctx.fillRect(16, 110, 140, 10);
  ctx.fillStyle = '#0ff'; ctx.fillRect(16, 110, 140 * (levelProgress / levelTarget), 10);
  ctx.strokeStyle = '#fff4'; ctx.strokeRect(16, 110, 140, 10);
  ctx.fillStyle = '#fff8'; ctx.fillText('PROGRESS', 18, 119);

  const powerTypes = ['slow','fastshot','tripleshot','pierce'];
  for (let i=0; i<powerTypes.length; i++) {
    const pt = powerTypes[i];
    const ap = activePowerups.find(a => a.type === pt);
    ctx.fillStyle = ap ? '#fff4' : '#fff1';
    ctx.fillRect(16 + i*34, 128, 30, 22);
    if (ap) {
      const colors: Record<string,string> = {slow:'#08f', fastshot:'#ff0', tripleshot:'#f80', pierce:'#0f8'};
      ctx.fillStyle = colors[pt];
      ctx.fillRect(16 + i*34, 128, 30 * (ap.remaining / ap.max), 22);
    }
    ctx.strokeStyle = '#fff4'; ctx.strokeRect(16 + i*34, 128, 30, 22);
  }

  ctx.fillStyle = '#111b';
  ctx.fillRect(VIEW_WIDTH - 130, VIEW_HEIGHT - 100, 122, 92);
  ctx.strokeStyle = '#fff4';
  ctx.strokeRect(VIEW_WIDTH - 130, VIEW_HEIGHT - 100, 122, 92);
  const mxs = 120 / WORLD_WIDTH, mys = 90 / WORLD_HEIGHT;
  ctx.fillStyle = '#0ff'; ctx.fillRect(VIEW_WIDTH -130 + hero.x*mxs -2, VIEW_HEIGHT - 100 + hero.y*mys -2, 4,4);
  ctx.strokeStyle = '#fff2'; ctx.strokeRect(VIEW_WIDTH -130 + cameraX*mxs, VIEW_HEIGHT -100 + cameraY*mys, VIEW_WIDTH*mxs, VIEW_HEIGHT*mys);
  for (const e of enemies) { ctx.fillStyle = e.color + '88'; ctx.fillRect(VIEW_WIDTH -130 + e.x*mxs -1, VIEW_HEIGHT -100 + e.y*mys -1, 2,2); }
  for (const b of bullets) { ctx.fillStyle = b.color; ctx.fillRect(VIEW_WIDTH -130 + b.x*mxs, VIEW_HEIGHT -100 + b.y*mys, 1,1); }

  if (instructionTimer > 0 && instructionTimer < 4) {
    ctx.globalAlpha = Math.min(instructionTimer, 4 - instructionTimer);
    ctx.fillStyle = '#fff';
    ctx.font = '14px monospace';
    ctx.textAlign = 'center';
    ctx.fillText('WASD / ARROW KEYS TO MOVE', VIEW_WIDTH/2, VIEW_HEIGHT/2 - 10);
    ctx.fillText('MOUSE TO AIM, CLICK TO SHOOT', VIEW_WIDTH/2, VIEW_HEIGHT/2 + 10);
    ctx.globalAlpha = 1;
  }

  if (levelAnnounceTimer > 0) {
    const a = levelAnnounceTimer > 1.5 ? 2.5 - levelAnnounceTimer : levelAnnounceTimer / 1.5;
    ctx.globalAlpha = Math.min(1, a);
    ctx.font = 'bold 48px monospace';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#0ff';
    ctx.fillText(`LEVEL ${String(level).padStart(2,'0')}`, VIEW_WIDTH/2, VIEW_HEIGHT/2);
    ctx.globalAlpha = 1;
  }

  for (const p of popups) {
    ctx.globalAlpha = p.life / 1.5;
    ctx.fillStyle = p.color;
    ctx.font = 'bold 14px monospace';
    ctx.textAlign = 'center';
    ctx.fillText(p.text, p.x - cameraX, p.y - cameraY);
  }
  ctx.globalAlpha = 1;

  ctx.restore();

  if (gameState === 'MENU') renderMenu();
  else if (gameState === 'PAUSED') renderPause();
  else if (gameState === 'GAME_OVER') renderGameOver();
  else if (gameState === 'STATISTICS') renderStatistics();
  else if (gameState === 'CREDITS') renderCredits();
  else if (gameState === 'CONFIRM') renderConfirm();
}

let lastHover = '';
function button(x: number, y: number, w: number, h: number, text: string, id: string, cb: ()=>void): boolean {
  const hover = mouseX >= x && mouseX <= x+w && mouseY >= y && mouseY <= y+h;
  if (hover && lastHover !== id) { playHover(); lastHover = id; }
  if (!hover && lastHover === id) lastHover = '';
  ctx.fillStyle = hover ? '#fff3' : '#fff1';
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = hover ? '#fffc' : '#fff6';
  ctx.lineWidth = hover ? 2 : 1;
  ctx.strokeRect(x, y, w, h);
  ctx.fillStyle = hover ? '#fff' : '#fffc';
  ctx.font = 'bold 16px monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x + w/2, y + h/2);
  if (hover && mouseDown) { playClick(); mouseDown = false; cb(); return true; }
  return hover;
}

function renderMenu() {
  ctx.fillStyle = '#000c';
  ctx.fillRect(0, 0, VIEW_WIDTH, VIEW_HEIGHT);
  ctx.font = 'bold 52px monospace';
  ctx.textAlign = 'center';
  ctx.fillStyle = '#0ff';
  ctx.fillText('NEON ARENA', VIEW_WIDTH/2, 140);
  ctx.fillStyle = '#f0f';
  ctx.fillText('SURVIVAL', VIEW_WIDTH/2, 195);
  button(VIEW_WIDTH/2 - 70, 260, 140, 44, 'PLAY', 'play', startGame);
  button(VIEW_WIDTH/2 - 70, 320, 140, 36, 'STATISTICS', 'stats', () => gameState = 'STATISTICS');
  button(VIEW_WIDTH/2 - 70, 370, 140, 36, 'CREDITS', 'credits', () => gameState = 'CREDITS');
  button(16, VIEW_HEIGHT - 50, 100, 30, stats.muted ? 'UNMUTE' : 'MUTE', 'mute', () => { stats.muted = !stats.muted; saveStats(); });
  button(126, VIEW_HEIGHT - 50, 100, 30, stats.autofire ? 'AUTO ON' : 'AUTO OFF', 'auto', () => { stats.autofire = !stats.autofire; saveStats(); });
}

function renderPause() {
  ctx.fillStyle = '#000a';
  ctx.fillRect(0,0,VIEW_WIDTH,VIEW_HEIGHT);
  ctx.font = 'bold 48px monospace'; ctx.textAlign = 'center'; ctx.fillStyle = '#fff'; ctx.fillText('PAUSED', VIEW_WIDTH/2, VIEW_HEIGHT/2 - 60);
  button(VIEW_WIDTH/2 - 60, VIEW_HEIGHT/2, 120, 40, 'RESUME', 'resume', () => gameState = 'PLAYING');
  button(VIEW_WIDTH/2 - 60, VIEW_HEIGHT/2 + 55, 120, 36, 'MENU', 'pausemenu', () => { confirmText = 'EXIT TO MENU?'; confirmCallback = () => gameState = 'MENU'; gameState = 'CONFIRM'; });
}

function renderGameOver() {
  ctx.fillStyle = '#000c';
  ctx.fillRect(0,0,VIEW_WIDTH,VIEW_HEIGHT);
  ctx.font = 'bold 48px monospace'; ctx.textAlign = 'center'; ctx.fillStyle = '#f44'; ctx.fillText('GAME OVER', VIEW_WIDTH/2, 100);
  ctx.font = '18px monospace'; ctx.fillStyle = '#fff';
  const fmtTime = (t: number) => `${Math.floor(t/60)}:${String(Math.floor(t%60)).padStart(2,'0')}`;
  ctx.fillText(`SCORE:      ${score}`, VIEW_WIDTH/2, 170);
  ctx.fillText(`LEVEL:      ${level}`, VIEW_WIDTH/2, 195);
  ctx.fillText(`KILLS:      ${kills}`, VIEW_WIDTH/2, 220);
  ctx.fillText(`BULLETS:    ${bulletsFired}`, VIEW_WIDTH/2, 245);
  ctx.fillText(`POWERUPS:   ${powerupsCollected}`, VIEW_WIDTH/2, 270);
  ctx.fillText(`TIME:       ${fmtTime(runTime)}`, VIEW_WIDTH/2, 295);
  button(VIEW_WIDTH/2 - 70, 360, 140, 40, 'PLAY AGAIN', 'replay', startGame);
  button(VIEW_WIDTH/2 - 70, 415, 140, 36, 'MENU', 'gomenu', () => gameState = 'MENU');
}

function renderStatistics() {
  ctx.fillStyle = '#111';
  ctx.fillRect(0,0,VIEW_WIDTH,VIEW_HEIGHT);
  ctx.font = 'bold 32px monospace'; ctx.textAlign = 'center'; ctx.fillStyle = '#0ff'; ctx.fillText('STATISTICS', VIEW_WIDTH/2, 70);
  ctx.font = '16px monospace'; ctx.fillStyle = '#fff';
  const fmtTime = (t: number) => `${Math.floor(t/60)}:${String(Math.floor(t%60)).padStart(2,'0')}`;
  ctx.fillText(`BEST SCORE:     ${stats.bestScore}`, VIEW_WIDTH/2, 130);
  ctx.fillText(`HIGHEST LEVEL:  ${stats.highestLevel}`, VIEW_WIDTH/2, 155);
  ctx.fillText(`ROUNDS PLAYED:  ${stats.roundsPlayed}`, VIEW_WIDTH/2, 180);
  ctx.fillText(`TOTAL KILLS:    ${stats.totalKills}`, VIEW_WIDTH/2, 205);
  ctx.fillText(`TOTAL BULLETS:  ${stats.totalBullets}`, VIEW_WIDTH/2, 230);
  ctx.fillText(`TOTAL POWERUPS: ${stats.totalPowerups}`, VIEW_WIDTH/2, 255);
  ctx.fillText(`TOTAL TIME:     ${fmtTime(stats.totalTime)}`, VIEW_WIDTH/2, 280);
  button(VIEW_WIDTH/2 - 70, 350, 140, 40, 'CLEAR DATA', 'cleardata', () => { confirmText = 'DELETE ALL SAVED DATA?'; confirmCallback = () => { stats = loadStats(); localStorage.removeItem('neonArenaStats'); stats = loadStats(); gameState = 'STATISTICS'; }; gameState = 'CONFIRM'; });
  button(VIEW_WIDTH/2 - 70, 410, 140, 36, 'MENU', 'statmenu', () => gameState = 'MENU');
}

function renderCredits() {
  ctx.fillStyle = '#111';
  ctx.fillRect(0,0,VIEW_WIDTH,VIEW_HEIGHT);
  ctx.font = 'bold 32px monospace'; ctx.textAlign = 'center'; ctx.fillStyle = '#f0f'; ctx.fillText('CREDITS', VIEW_WIDTH/2, 100);
  ctx.font = '16px monospace'; ctx.fillStyle = '#fff';
  ctx.fillText('NEON ARENA SURVIVAL', VIEW_WIDTH/2, 170);
  ctx.fillText('Built with HTML5 Canvas & TypeScript', VIEW_WIDTH/2, 200);
  ctx.fillText('Original design 2025', VIEW_WIDTH/2, 230);
  button(VIEW_WIDTH/2 - 70, 350, 140, 40, 'MENU', 'credmenu', () => gameState = 'MENU');
}

function renderConfirm() {
  ctx.fillStyle = '#000d';
  ctx.fillRect(0,0,VIEW_WIDTH,VIEW_HEIGHT);
  ctx.font = 'bold 24px monospace'; ctx.textAlign = 'center'; ctx.fillStyle = '#f80'; ctx.fillText(confirmText, VIEW_WIDTH/2, VIEW_HEIGHT/2 - 40);
  button(VIEW_WIDTH/2 - 80, VIEW_HEIGHT/2 + 10, 70, 36, 'YES', 'cfmyes', () => { if (confirmCallback) confirmCallback(); confirmCallback = null; gameState = gameState === 'CONFIRM' ? 'MENU' : gameState; });
  button(VIEW_WIDTH/2 + 10, VIEW_HEIGHT/2 + 10, 70, 36, 'NO', 'cfmno', () => { confirmCallback = null; gameState = gameState === 'PAUSED' ? 'PAUSED' : 'STATISTICS'; });
}

function loop(time: number) {
  deltaTime = Math.min((time - lastTime) / 1000, 0.1);
  lastTime = time;
  update(deltaTime);
  render();
  requestAnimationFrame(loop);
}

window.addEventListener('keydown', e => {
  keys[e.code] = true;
  if (e.code === 'Escape' && gameState === 'PLAYING') gameState = 'PAUSED';
  else if (e.code === 'Escape' && gameState === 'PAUSED') gameState = 'PLAYING';
});
window.addEventListener('keyup', e => keys[e.code] = false);

canvas.addEventListener('mousemove', e => { const r = canvas.getBoundingClientRect(); mouseX = e.clientX - r.left; mouseY = e.clientY - r.top; });
canvas.addEventListener('mousedown', e => { if (e.button === 0) { mouseDown = true; initAudio(); } });
canvas.addEventListener('mouseup', e => { if (e.button === 0) mouseDown = false; });
window.addEventListener('blur', () => { if (gameState === 'PLAYING') gameState = 'PAUSED'; });

stats = loadStats();
resetRun();
document.body.classList.add('loaded');
requestAnimationFrame(loop);
