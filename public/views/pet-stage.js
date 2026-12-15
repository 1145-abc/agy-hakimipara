/**
 * GEMINI 桌宠交互舞台引擎 (public/views/pet-stage.js)
 *
 * - 12fps 角色骨骼/序列帧步进 与 60fps 拖拽悬垂惯性倾角物理 完全解耦
 * - 支持三套外观：内置离线 Q 版紫发猫耳娘 (gemini-rig)、Aboutme-Pets 原版 WebP 序列帧 (aboutme-gemini)、自设参考图 (custom-avatar)
 * - SSE (/api/pet/events) 实时同步 workStatus、连续三态作息、四档情绪标签与 QQ/微信双向气泡镜像
 */
(function () {
  const urlParams = new URLSearchParams(window.location.search);
  const consoleToken = urlParams.get('token') || '';
  const sidecarToken = urlParams.get('sidecarToken') || '';
  const isEmbed = urlParams.get('mode') === 'embed' || window.self !== window.top;

  const stageEl = document.getElementById('petStage');
  const actorEl = document.getElementById('petActor');
  const bubbleEl = document.getElementById('petBubble');
  const bubbleChannelEl = document.getElementById('petBubbleChannel');
  const bubbleEmotionEl = document.getElementById('petBubbleEmotion');
  const bubbleTextEl = document.getElementById('petBubbleText');
  const audioReplayBtn = document.getElementById('petAudioReplayBtn');
  const voiceAudioEl = document.getElementById('petVoiceAudio');

  const namePill = document.getElementById('petNamePill');
  const statusPill = document.getElementById('petStatusPill');
  const circadianPill = document.getElementById('petCircadianPill');
  const focusBtn = document.getElementById('petFocusBtn');
  const voiceBtn = document.getElementById('petVoiceBtn');
  const compactBtn = document.getElementById('petCompactBtn');
  const skinBtn = document.getElementById('petSkinBtn');
  const popBtn = document.getElementById('petPopBtn');
  const interopHint = document.getElementById('petInteropHint');
  const fpsHint = document.getElementById('petFpsHint');
  const chatForm = document.getElementById('petChatForm');
  const chatInput = document.getElementById('petChatInput');
  const chatSendBtn = document.getElementById('petChatSendBtn');

  const crossPetImg = document.getElementById('petCrossPetImg');
  const rigSvg = document.getElementById('petRigSvg');
  const spriteCanvas = document.getElementById('petSpriteCanvas');
  const customAvatarImg = document.getElementById('petCustomAvatar');

  if (isEmbed) {
    document.documentElement.classList.add('is-embed');
    try {
      const parentDocEl = window.parent && window.parent !== window && window.parent.document && window.parent.document.documentElement;
      if (parentDocEl) {
        const syncParentTheme = () => {
          const t = parentDocEl.dataset && parentDocEl.dataset.theme;
          if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
        };
        syncParentTheme();
        if (typeof MutationObserver === 'function') {
          new MutationObserver(syncParentTheme).observe(parentDocEl, { attributes: true, attributeFilter: ['data-theme'] });
        }
      }
    } catch {}
  }

  if (isEmbed && popBtn) {
    popBtn.hidden = false;
    popBtn.addEventListener('click', () => {
      void petApi('/api/pet/open', 'POST', {}).catch(() => {
        const popUrl = new URL('/pet', window.location.origin);
        if (consoleToken) popUrl.searchParams.set('token', consoleToken);
        if (sidecarToken) popUrl.searchParams.set('sidecarToken', sidecarToken);
        popUrl.searchParams.set('mode', 'popup');
        window.open(popUrl.toString(), 'hakimi_gemini_pet', 'width=380,height=520,menubar=no,toolbar=no,location=no,status=no');
      });
    });
  }

  function attachAuthParams(u) {
    if (consoleToken) u.searchParams.set('token', consoleToken);
    if (sidecarToken) u.searchParams.set('sidecarToken', sidecarToken);
    return u;
  }

  function buildHeaders(extra = {}) {
    const h = { ...extra };
    if (consoleToken) h['x-console-token'] = consoleToken;
    if (sidecarToken) h['x-sidecar-token'] = sidecarToken;
    return h;
  }

  async function petApi(path, method = 'GET', body = null) {
    const opts = {
      method,
      headers: buildHeaders(body ? { 'Content-Type': 'application/json' } : {}),
    };
    if (body) opts.body = JSON.stringify(body);
    const u = attachAuthParams(new URL(path, window.location.origin));
    const res = await fetch(u.toString(), opts);
    return res.json();
  }

  // ── 状态数据 ──
  const SKINS = ['crosspet-hagemi', 'gemini-rig', 'aboutme-gemini', 'custom-avatar'];
  const SKIN_LABELS = {
    'crosspet-hagemi': 'CrossPet猫娘',
    'gemini-rig': 'Q版猫耳娘',
    'aboutme-gemini': 'Aboutme原版',
    'custom-avatar': '自设头像',
  };
  const STATUS_LABELS = {
    idle: '✨ 待机陪伴',
    listening: '👂 倾听中',
    thinking: '💭 思考中…',
    speaking: '💬 说话中',
    sleeping: '💤 熟睡中',
    dragging: '🐾 被拎起来啦',
    dizzy: '🌀 晕乎乎',
    focus: '🎯 专注免打扰',
  };
  const EMOTION_LABELS = {
    confident: '✨ 自信',
    curious: '❓ 好奇',
    shocked: '⚡ 震惊',
    sleepy: '💤 犯困',
  };
  const CIRCADIAN_LABELS = {
    waking: '🌅 刚醒迷糊',
    awake: '☀️ 精神饱满',
    drowsy: '🌙 睡前犯困',
    sleeping: '💤 睡眠休息',
  };

  let petState = {
    skin: 'crosspet-hagemi',
    fps: 12,
    scale: 1,
    focusMode: false,
    voiceEnabled: false,
    workStatus: 'idle',
    emotion: 'confident',
    circadianPhase: 'awake',
    tempPose: '',
    tempPoseUntil: 0,
  };

  let lastAudioSrc = '';

  function playBase64Audio(base64, mimeType) {
    if (!base64 || !voiceAudioEl) return;
    lastAudioSrc = `data:${mimeType || 'audio/mpeg'};base64,${base64}`;
    voiceAudioEl.src = lastAudioSrc;
    if (audioReplayBtn) audioReplayBtn.hidden = false;
    voiceAudioEl.play?.().catch(() => {});
  }

  audioReplayBtn?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (lastAudioSrc && voiceAudioEl) {
      voiceAudioEl.currentTime = 0;
      voiceAudioEl.play?.().catch(() => {});
    }
  });

  // ── Aboutme-Pets WebP 序列帧加载器 ──
  let aboutmeMeta = null;
  let aboutmeSheets = new Map();
  let aboutmeLoading = false;
  let aboutmeFailed = false;

  async function ensureAboutmeAssetsLoaded() {
    if (aboutmeMeta || aboutmeLoading) return;
    aboutmeLoading = true;
    try {
      const u = attachAuthParams(new URL('/api/pet/aboutme/pet.json', window.location.origin));
      const res = await fetch(u.toString());
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const meta = await res.json();
      aboutmeMeta = meta;
      aboutmeFailed = false;
    } catch {
      aboutmeFailed = true;
    } finally {
      aboutmeLoading = false;
      syncSkinVisibility();
    }
  }

  function loadSheetImage(fileName) {
    if (aboutmeSheets.has(fileName)) return aboutmeSheets.get(fileName);
    const img = new Image();
    const u = attachAuthParams(new URL(`/api/pet/aboutme/${encodeURIComponent(fileName)}`, window.location.origin));
    img.src = u.toString();
    aboutmeSheets.set(fileName, img);
    return img;
  }

  let currentCrossPetPose = '';
  let crossPetMissing = false;

  if (crossPetImg) {
    crossPetImg.addEventListener('error', () => {
      if (!crossPetMissing) {
        crossPetMissing = true;
        syncSkinVisibility();
      }
    });
    crossPetImg.addEventListener('load', () => {
      if (crossPetMissing) {
        crossPetMissing = false;
        syncSkinVisibility();
      }
    });
  }

  function resolveCrossPetPose() {
    const now = Date.now();
    if (petState.tempPose && petState.tempPoseUntil > now) return petState.tempPose;
    if (phys.dragging) return 'float.webp';
    if (petState.workStatus === 'dizzy') return 'dizzy.webp';
    if (petState.workStatus === 'thinking') return 'thinking.webp';
    if (petState.workStatus === 'listening') return 'listening.webp';
    if (petState.workStatus === 'speaking') {
      if (petState.emotion === 'curious') return 'asking.webp';
      if (petState.emotion === 'shocked') return 'surprised.webp';
      return 'happy.webp';
    }
    if (petState.workStatus === 'sleeping' || petState.circadianPhase === 'sleeping') return 'sleeping.webp';
    if (petState.workStatus === 'focus') return 'reading.webp';
    if (petState.circadianPhase === 'waking' || petState.circadianPhase === 'drowsy' || petState.emotion === 'sleepy') return 'yawn.webp';
    if (petState.emotion === 'shocked') return 'surprised.webp';
    if (petState.emotion === 'curious') return 'asking.webp';
    const idlePool = ['idle.webp', 'idle-2.webp', 'idle-3.webp'];
    return idlePool[Math.floor(animTick / 48) % idlePool.length] || 'idle.webp';
  }

  function syncCrossPetPose() {
    if (!crossPetImg || crossPetImg.hidden || crossPetMissing) return;
    const pose = resolveCrossPetPose();
    if (pose === currentCrossPetPose && crossPetImg.dataset.loadedPose === pose) return;
    currentCrossPetPose = pose;
    crossPetImg.dataset.loadedPose = pose;
    const u = attachAuthParams(new URL(`/api/pet/crosspet-art?name=${encodeURIComponent(pose)}`, window.location.origin));
    crossPetImg.src = u.toString();
  }

  function triggerTempCrossPetPose(poseFile, durationMs = 2800) {
    petState.tempPose = poseFile;
    petState.tempPoseUntil = Date.now() + durationMs;
    syncCrossPetPose();
  }

  function syncSkinVisibility() {
    let activeSkin = SKINS.includes(petState.skin) ? petState.skin : 'crosspet-hagemi';
    if (activeSkin === 'aboutme-gemini' && aboutmeFailed) activeSkin = 'crosspet-hagemi';
    if (activeSkin === 'crosspet-hagemi' && crossPetMissing) activeSkin = 'gemini-rig';
    if (crossPetImg) {
      crossPetImg.hidden = activeSkin !== 'crosspet-hagemi';
      if (!crossPetImg.hidden) syncCrossPetPose();
    }
    if (rigSvg) rigSvg.style.display = activeSkin === 'gemini-rig' ? 'block' : 'none';
    if (spriteCanvas) spriteCanvas.hidden = activeSkin !== 'aboutme-gemini';
    if (customAvatarImg) {
      if (activeSkin === 'custom-avatar') {
        const u = attachAuthParams(new URL('/api/pet/avatar', window.location.origin));
        if (!customAvatarImg.dataset.loadedSrc) {
          customAvatarImg.src = u.toString();
          customAvatarImg.dataset.loadedSrc = '1';
          customAvatarImg.onerror = () => {
            petState.skin = crossPetMissing ? 'gemini-rig' : 'crosspet-hagemi';
            syncSkinVisibility();
          };
        }
        customAvatarImg.hidden = false;
      } else {
        customAvatarImg.hidden = true;
      }
    }
    if (skinBtn) {
      skinBtn.textContent = `🎨 ${SKIN_LABELS[activeSkin] || '换装'}`;
    }
  }

  function applyStatusSnapshot(snap) {
    if (!snap || typeof snap !== 'object') return;
    const cfg = snap.config || {};
    if (cfg.skin === 'crosspet-hagemi' && crossPetMissing) {
      crossPetMissing = false;
      currentCrossPetPose = '';
      if (crossPetImg) delete crossPetImg.dataset.loadedPose;
    }
    petState.skin = cfg.skin || petState.skin;
    petState.fps = Number(cfg.fps) || 12;
    petState.scale = Number(cfg.scale) || 1;
    petState.focusMode = cfg.focusMode === true;
    petState.voiceEnabled = cfg.voiceEnabled === true;
    petState.workStatus = snap.workStatus || 'idle';
    petState.emotion = snap.emotion || 'confident';
    petState.circadianPhase = snap.circadian?.phase || 'awake';

    if (namePill) namePill.textContent = `🐾 ${snap.displayName || 'Gemini 猫耳娘'}`;
    if (statusPill) statusPill.textContent = STATUS_LABELS[petState.workStatus] || STATUS_LABELS.idle;
    if (circadianPill) {
      const cLabel = CIRCADIAN_LABELS[petState.circadianPhase] || '☀️ 清醒';
      const mLabel = snap.mood?.label ? ` · ${snap.mood.label}` : '';
      circadianPill.textContent = `${cLabel}${mLabel}`;
    }
    if (focusBtn) focusBtn.classList.toggle('is-on', petState.focusMode);
    if (voiceBtn) voiceBtn.classList.toggle('is-on', petState.voiceEnabled);
    if (fpsHint) fpsHint.textContent = `${petState.fps}fps 动画 · 60fps 物理`;

    if (interopHint && snap.interop) {
      const parts = ['桌面桌宠'];
      if (snap.interop.ownerQqConfigured) parts.push(`QQ(${snap.interop.ownerQq})`);
      if (snap.interop.ownerWechatConfigured) parts.push(`微信(${snap.interop.ownerWechatId})`);
      interopHint.textContent = snap.interop.syncEnabled
        ? `🔗 猫的记忆互通：${parts.join(' ↔ ')}`
        : '🔒 桌宠独立记忆模式';
    }

    if (petState.skin === 'aboutme-gemini') {
      void ensureAboutmeAssetsLoaded();
    }
    syncSkinVisibility();
    syncRigExpression();
  }

  function showBubble(b) {
    if (!b || !b.text || !bubbleEl) return;
    bubbleEl.hidden = false;
    const chMap = {
      desktop: '🐾 桌面萌宠',
      qq: '📱 QQ私聊同步',
      wechat: '💬 微信私聊同步',
    };
    const prefix = b.sender === 'owner' ? '🧑‍💻 主人' : (chMap[b.channel] || '🐾 桌面萌宠');
    if (bubbleChannelEl) bubbleChannelEl.textContent = prefix;
    if (bubbleEmotionEl) bubbleEmotionEl.textContent = EMOTION_LABELS[b.emotion] || '✨ 自信';
    if (bubbleTextEl) bubbleTextEl.textContent = b.text;
    if (b.emotion) {
      petState.emotion = b.emotion;
      syncRigExpression();
    }
    if (b.audioBase64) {
      playBase64Audio(b.audioBase64, b.audioMimeType);
    }
  }

  function syncRigExpression() {
    const isDizzy = petState.workStatus === 'dizzy';
    const emo = isDizzy ? 'dizzy' : (petState.emotion || 'confident');
    const map = {
      confident: 'emoConfident',
      curious: 'emoCurious',
      shocked: 'emoShocked',
      sleepy: 'emoSleepy',
      dizzy: 'emoDizzy',
    };
    for (const [k, id] of Object.entries(map)) {
      const el = document.getElementById(id);
      if (el) el.style.display = k === emo ? 'block' : 'none';
    }
    syncCrossPetPose();
  }

  // ── 60fps 拖拽悬垂惯性倾角物理 + 摇晃眩晕检测 ──
  const phys = {
    x: 0,
    y: 18,
    vx: 0,
    tiltDeg: 0,
    tiltVel: 0,
    dragging: false,
    pointerId: null,
    lastClientX: 0,
    lastClientY: 0,
    dragMoved: false,
    reversals: [],
    lastVxSign: 0,
  };

  function spawnHeart(clientX, clientY) {
    if (!stageEl) return;
    const rect = stageEl.getBoundingClientRect();
    const el = document.createElement('div');
    el.className = 'pet-heart';
    el.textContent = ['💜', '✨', '🐾', '💗'][Math.floor(Math.random() * 4)];
    el.style.left = `${(clientX || rect.width / 2) - rect.left - 8 + (Math.random() * 24 - 12)}px`;
    el.style.top = `${(clientY || rect.height / 2) - rect.top - 16}px`;
    stageEl.appendChild(el);
    setTimeout(() => el.remove(), 960);
  }

  actorEl?.addEventListener('pointerdown', (ev) => {
    if (ev.target.closest('.pet-bubble') || ev.target.closest('button')) return;
    phys.dragging = true;
    phys.dragMoved = false;
    phys.pointerId = ev.pointerId;
    phys.lastClientX = ev.clientX;
    phys.lastClientY = ev.clientY;
    actorEl.classList.add('is-dragging');
    actorEl.setPointerCapture?.(ev.pointerId);
  });

  window.addEventListener('pointermove', (ev) => {
    if (!phys.dragging || ev.pointerId !== phys.pointerId) return;
    const dx = ev.clientX - phys.lastClientX;
    const dy = ev.clientY - phys.lastClientY;
    if (Math.abs(dx) + Math.abs(dy) > 3) phys.dragMoved = true;
    phys.lastClientX = ev.clientX;
    phys.lastClientY = ev.clientY;
    phys.x += dx;
    phys.y += dy;
    phys.vx = dx;

    // 快速左右摇晃眩晕检测
    if (Math.abs(dx) > 14) {
      const sign = dx > 0 ? 1 : -1;
      const now = performance.now();
      if (phys.lastVxSign && sign !== phys.lastVxSign) {
        phys.reversals.push(now);
        phys.reversals = phys.reversals.filter((t) => now - t < 900);
        if (phys.reversals.length >= 4 && petState.workStatus !== 'dizzy') {
          phys.reversals = [];
          petState.workStatus = 'dizzy';
          syncRigExpression();
          showBubble({ sender: 'pet', channel: 'desktop', text: '呜哇——别晃啦，脑子里的猫粮要摇匀啦 @-@！', emotion: 'shocked' });
          void petApi('/api/pet/interact', 'POST', { action: 'dizzy' }).catch(() => {});
        }
      }
      phys.lastVxSign = sign;
    }
  });

  function endDrag(ev) {
    if (!phys.dragging || (ev && ev.pointerId !== phys.pointerId)) return;
    phys.dragging = false;
    actorEl?.classList.remove('is-dragging');
    try { actorEl?.releasePointerCapture?.(phys.pointerId); } catch {}
    phys.pointerId = null;
    if (!phys.dragMoved) {
      chatInput?.focus();
    }
  }
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);

  actorEl?.addEventListener('dblclick', (ev) => {
    if (ev.target.closest('.pet-bubble')) return;
    spawnHeart(ev.clientX, ev.clientY);
    triggerTempCrossPetPose('pat.webp', 2500);
    void petApi('/api/pet/interact', 'POST', { action: 'pet_head' })
      .then((r) => { if (r?.status?.lastBubble) showBubble(r.status.lastBubble); })
      .catch(() => {});
  });

  compactBtn?.addEventListener('click', () => {
    triggerTempCrossPetPose('compact.webp', 4200);
    showBubble({
      sender: 'pet',
      channel: 'desktop',
      text: '🧳 正在坐在行李箱上帮主人压实上下文记忆喵～',
      emotion: 'confident',
    });
    void petApi('/api/pet/float-action', 'POST', { action: 'compact_demo' }).catch(() => {});
  });

  // ── 12fps 角色帧动画步进器（与 60fps 物理循环完全解耦） ──
  let animTick = 0;
  let lastAnimStepAt = performance.now();

  function stepCharacterFrame12Fps() {
    animTick += 1;
    const isSpeaking = petState.workStatus === 'speaking';
    const isSleeping = petState.workStatus === 'sleeping' || petState.circadianPhase === 'sleeping';

    // 1. Q版矢量骨骼 12fps 离散动画帧（耳朵微动、尾巴摆动、说话口型开合、呼吸起伏）
    const tailEl = document.getElementById('rigTail');
    const earLEl = document.getElementById('rigEarL');
    const earREl = document.getElementById('rigEarR');
    const headEl = document.getElementById('rigHead');
    const mouthClosed = document.getElementById('rigMouthClosed');
    const mouthOpen = document.getElementById('rigMouthOpen');

    const breathY = isSleeping ? Math.sin(animTick * 0.25) * 2.2 : Math.sin(animTick * 0.45) * 1.8;
    const tailAngle = Math.sin(animTick * (isSpeaking ? 0.8 : 0.35)) * (isSleeping ? 6 : 16);
    const earTwitch = (animTick % 28 === 0 || animTick % 28 === 1) ? -7 : 0;

    if (tailEl) tailEl.setAttribute('transform', `translate(132,158) rotate(${tailAngle.toFixed(1)})`);
    if (headEl) headEl.setAttribute('transform', `translate(0,${breathY.toFixed(2)})`);
    if (earLEl) earLEl.setAttribute('transform', `rotate(${earTwitch} 62 50)`);
    if (earREl) earREl.setAttribute('transform', `rotate(${-earTwitch} 138 50)`);

    const openMouthNow = isSpeaking && (animTick % 3 !== 0);
    if (mouthClosed) mouthClosed.style.display = openMouthNow ? 'none' : 'block';
    if (mouthOpen) mouthOpen.style.display = openMouthNow ? 'block' : 'none';

    // 2. CrossPet 猫娘姿态轮换与 Aboutme-Pets WebP 序列帧绘制
    if (petState.skin === 'crosspet-hagemi') {
      syncCrossPetPose();
    }
    if (petState.skin === 'aboutme-gemini' && aboutmeMeta && spriteCanvas && !spriteCanvas.hidden) {
      drawAboutmeFrame(animTick);
    }
  }

  function drawAboutmeFrame(tick) {
    const ctx = spriteCanvas.getContext('2d');
    if (!ctx || !aboutmeMeta) return;
    const states = aboutmeMeta.states || aboutmeMeta.animations || {};
    const desired = phys.dragging
      ? (states.drag || states.idle)
      : (petState.workStatus === 'speaking'
        ? (states.talk || states.speak || states.idle)
        : (petState.emotion === 'sleepy' ? (states.sleep || states.idle) : states.idle));
    const stateDef = desired || Object.values(states)[0];
    if (!stateDef) return;
    const sheetFile = stateDef.file || stateDef.src || aboutmeMeta.sprite || 'idle.webp';
    const img = loadSheetImage(sheetFile);
    if (!img || !img.complete || !img.naturalWidth) return;

    const cols = Number(stateDef.cols || stateDef.columns || stateDef.frames || 1) || 1;
    const rows = Number(stateDef.rows || 1) || 1;
    const total = Number(stateDef.frameCount || stateDef.frames || (cols * rows)) || 1;
    const idx = tick % Math.max(1, total);
    const fw = Number(stateDef.frameWidth) || Math.floor(img.naturalWidth / cols);
    const fh = Number(stateDef.frameHeight) || Math.floor(img.naturalHeight / rows);
    const sx = (idx % cols) * fw;
    const sy = Math.floor(idx / cols) * fh;

    ctx.clearRect(0, 0, spriteCanvas.width, spriteCanvas.height);
    ctx.drawImage(img, sx, sy, fw, fh, 0, 0, spriteCanvas.width, spriteCanvas.height);
  }

  function tick60Fps(now) {
    // 60fps 阻尼弹簧悬垂物理
    const targetTilt = phys.dragging
      ? Math.max(-28, Math.min(28, -phys.vx * 1.35))
      : 0;
    const force = (targetTilt - phys.tiltDeg) * 0.18;
    phys.tiltVel = (phys.tiltVel + force) * 0.76;
    phys.tiltDeg += phys.tiltVel;
    phys.vx *= 0.82;

    // 边界柔和回弹
    if (!phys.dragging && stageEl) {
      const maxX = Math.max(40, stageEl.clientWidth * 0.36);
      const maxY = Math.max(30, stageEl.clientHeight * 0.32);
      if (phys.x > maxX) phys.x += (maxX - phys.x) * 0.15;
      if (phys.x < -maxX) phys.x += (-maxX - phys.x) * 0.15;
      if (phys.y > maxY) phys.y += (maxY - phys.y) * 0.15;
      if (phys.y < -maxY) phys.y += (-maxY - phys.y) * 0.15;
    }

    if (actorEl) {
      const sc = Number(petState.scale) || 1;
      const bobY = (!phys.dragging && petState.skin === 'crosspet-hagemi') ? Math.sin(now * 0.0028) * 3.5 : 0;
      actorEl.style.transform = `translate3d(${phys.x.toFixed(1)}px, ${(phys.y + bobY).toFixed(1)}px, 0) rotate(${phys.tiltDeg.toFixed(2)}deg) scale(${sc})`;
    }

    // 独立 12fps 动画累加器
    const intervalMs = 1000 / Math.max(8, Math.min(24, Number(petState.fps) || 12));
    if (now - lastAnimStepAt >= intervalMs) {
      lastAnimStepAt = now;
      stepCharacterFrame12Fps();
    }
    requestAnimationFrame(tick60Fps);
  }

  // ── 顶栏快捷开关与底部聊天框 ──
  focusBtn?.addEventListener('click', async () => {
    try {
      const r = await petApi('/api/pet/focus', 'POST', {});
      if (r?.status) applyStatusSnapshot(r.status);
      showBubble({
        sender: 'pet',
        channel: 'desktop',
        text: r?.focusMode
          ? '好哒，进入专注免打扰模式～我乖乖趴着陪你，不主动弹窗打扰你工作！'
          : '专注模式解除啦～伸个懒腰，随时找我玩哦！',
        emotion: 'confident',
      });
    } catch {}
  });

  voiceBtn?.addEventListener('click', async () => {
    try {
      const r = await petApi('/api/pet/config', 'POST', { voiceEnabled: !petState.voiceEnabled });
      if (r?.status) applyStatusSnapshot(r.status);
    } catch {}
  });

  skinBtn?.addEventListener('click', async () => {
    const idx = SKINS.indexOf(petState.skin);
    const nextSkin = SKINS[(idx + 1) % SKINS.length];
    try {
      const r = await petApi('/api/pet/config', 'POST', { skin: nextSkin });
      if (r?.status) applyStatusSnapshot(r.status);
    } catch {}
  });

  chatForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const text = chatInput?.value?.trim() || '';
    if (!text) return;
    if (chatInput) chatInput.value = '';
    if (chatSendBtn) {
      chatSendBtn.disabled = true;
      chatSendBtn.textContent = '思考…';
    }
    showBubble({ sender: 'owner', channel: 'desktop', text, emotion: 'curious' });
    try {
      const r = await petApi('/api/pet/chat', 'POST', { text });
      if (r?.ok) {
        if (r.status) applyStatusSnapshot(r.status);
        showBubble({
          sender: 'pet',
          channel: 'desktop',
          text: r.reply,
          emotion: r.emotion || 'confident',
          audioBase64: r.audioBase64 || '',
          audioMimeType: r.audioMimeType || '',
        });
      } else {
        showBubble({
          sender: 'pet',
          channel: 'desktop',
          text: `呜…刚才走神啦（${r?.error || '请求失败'}）`,
          emotion: 'shocked',
        });
      }
    } catch (err) {
      showBubble({
        sender: 'pet',
        channel: 'desktop',
        text: `连接桥接失败：${err?.message ?? err}`,
        emotion: 'shocked',
      });
    } finally {
      if (chatSendBtn) {
        chatSendBtn.disabled = false;
        chatSendBtn.textContent = '发送';
      }
    }
  });

  // ── 启动加载与 SSE 实时订阅 ──
  function connectSse() {
    const u = attachAuthParams(new URL('/api/pet/events', window.location.origin));
    const es = new EventSource(u.toString());
    es.addEventListener('state', (ev) => {
      try { applyStatusSnapshot(JSON.parse(ev.data)); } catch {}
    });
    es.addEventListener('bubble', (ev) => {
      try { showBubble(JSON.parse(ev.data)); } catch {}
    });
    es.onerror = () => {
      es.close();
      setTimeout(connectSse, 3500);
    };
  }

  void petApi('/api/pet/status').then((snap) => {
    if (snap?.ok) {
      applyStatusSnapshot(snap);
      if (snap.lastBubble) showBubble(snap.lastBubble);
    }
  }).catch(() => {});

  connectSse();
  requestAnimationFrame(tick60Fps);
})();
