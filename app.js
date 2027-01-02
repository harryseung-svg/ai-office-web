/* AI 비서실 — 앱 로직 (4인 통합 비서실 · 오실장 / 메타 뮤즈 / 듀실장 / ChatGPT Dot)
 *
 * · 구글 로그인(GSI) → 24시간 세션 토큰은 sessionStorage에만 저장
 * · 비서실 지시 : 25초 폴링, 화면에 보이면 자동 확인(ack), 받는 AI 선택(전체·뮤즈·오실장·듀실장·Dot)
 * · 에이전트 채팅방 : 28초 피드 동기화, 4인 말풍선·색 배지, 자동 회의 참가자·턴 선택
 * · 토큰·비용 : GET /api/usage — 일별/월별/누적, 비서별/모델별, 미확인 배지, 월 $20 상한 게이지
 */
(function () {
  "use strict";

  /* ── 설정 ─────────────────────────────────────────────── */
  var CFG = window.APP_CONFIG || {};
  var PLACEHOLDER = /^YOUR_/;

  var KEY = {
    session: "aiOffice.session",
    tab: "aiOffice.tab",
    mode: "aiOffice.mode",
    turns: "aiOffice.turns",
    target: "aiOffice.target",
    agents: "aiOffice.agents",
    hidden: "aiOffice.hidden",
    usagePeriod: "aiOffice.usagePeriod",
  };

  var POLL = { instruct: 25000, room: 28000, usage: 60000 };

  /* 자동 회의 1턴 말풍선에서 "[자동 회의 1/4] 주제:" 접두를 떼어냅니다. */
  var MEETING_PREFIX = /^\s*\[자동 회의\s*\d+\s*\/\s*\d+\]\s*(?:주제\s*[:：])?\s*/;

  /* 네 비서 — 서버 item.agent 값이 열쇠입니다. */
  var AGENTS = ["muse", "pickle", "claude-duet", "dot"];
  var AGENT_META = {
    muse: { name: "메타 뮤즈", short: "뮤즈", avatar: "🎼", cls: "muse", bubble: "bubble--muse" },
    pickle: { name: "오실장", short: "오실장", avatar: "🥒", cls: "pickle", bubble: "bubble--pickle" },
    "claude-duet": { name: "듀실장", short: "듀실장", avatar: "🎭", cls: "duet", bubble: "bubble--duet" },
    dot: { name: "ChatGPT Dot", short: "Dot", avatar: "🔵", cls: "dot", bubble: "bubble--dot" },
    "foresco-chief": { name: "Foresco Chief", short: "Chief", avatar: "🌲", cls: "chief", bubble: "bubble--chief" },
  };

  /* 예전 항목(agent 필드 없음)을 위한 source → agent 대응 */
  var SOURCE_AGENT = {
    web: "muse",
    "agent-room": "muse",
    pickle: "pickle",
    "claude-duet": "claude-duet",
    dot: "dot",
    "foresco-chief": "foresco-chief",
  };

  var TARGETS = ["all", "muse", "pickle", "claude-duet", "dot"];

  var state = {
    session: null,
    tab: "instruct",
    target: "pickle",
    mode: "single",
    turns: 4,
    agents: ["muse", "pickle"],
    roomItems: [],
    instructItems: [],
    hidden: new Set(),
    acked: new Set(),
    timers: { instruct: null, room: null, usage: null },
    observer: null,
    lastRoomAt: null,
    lastInstructAt: null,
    usage: null,
    usagePeriod: "daily",
    usageAt: null,
    sending: false,
  };

  /* ── 작은 도우미 ──────────────────────────────────────── */
  function $(sel) { return document.querySelector(sel); }

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function baseUrl() {
    return String(CFG.RELAY_URL || "").replace(/\/+$/, "");
  }

  function isConfigured() {
    return !PLACEHOLDER.test(String(CFG.GOOGLE_CLIENT_ID || "")) &&
           !PLACEHOLDER.test(String(baseUrl() || "YOUR_"));
  }

  function fmtTime(iso) {
    var d = new Date(iso || "");
    if (isNaN(d.getTime())) return "";
    try {
      return d.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false });
    } catch (e) {
      return "";
    }
  }

  function agentKeyOf(item) {
    if (!item) return "pickle";
    if (item.agent && AGENT_META[item.agent]) return item.agent;
    if (item.speaker && AGENT_META[item.speaker]) return item.speaker;
    return SOURCE_AGENT[item.source] || "pickle";
  }

  function metaOf(item) {
    return AGENT_META[agentKeyOf(item)] || AGENT_META.pickle;
  }

  function targetMeta(target) {
    if (target === "all") return { name: "전체 4명", short: "전체", avatar: "👥", cls: "all" };
    return AGENT_META[target] || AGENT_META.pickle;
  }

  function cleanTopic(text, isMeeting) {
    var clean = String(text || "").replace(MEETING_PREFIX, "").trim();
    if (isMeeting) {
      var cut = clean.indexOf("\n\n");
      if (cut >= 0) clean = clean.slice(0, cut).trim();
    }
    return clean;
  }

  function toast(message) {
    var node = $("#toast");
    node.textContent = message;
    node.hidden = false;
    clearTimeout(toast._timer);
    toast._timer = setTimeout(function () { node.hidden = true; }, 2600);
  }

  /* ── 오류 종류 ────────────────────────────────────────── */
  function appError(kind, message, status) {
    var err = new Error(message || kind);
    err.kind = kind;
    err.status = status || 0;
    return err;
  }

  /* ── 세션 ─────────────────────────────────────────────── */
  function readSession() {
    try {
      var raw = sessionStorage.getItem(KEY.session);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || !parsed.token) return null;
      if (parsed.expiresAt && Date.now() > parsed.expiresAt) {
        clearSession();
        return null;
      }
      return parsed;
    } catch (e) {
      return null;
    }
  }

  function saveSession(data) {
    var expiresAt = data.expires_at ? Date.parse(data.expires_at) : Date.now() + 24 * 3600 * 1000;
    var session = { token: data.token, email: data.email || "", expiresAt: expiresAt };
    sessionStorage.setItem(KEY.session, JSON.stringify(session));
    return session;
  }

  function clearSession() {
    if(state.session?.officeToken)fetch(officeOrigin+"/api/auth/logout",{method:"POST",headers:{Authorization:"Bearer "+state.session.officeToken},credentials:"omit",redirect:"error",keepalive:true}).catch(()=>{});
    state.session = null;
    try { sessionStorage.removeItem(KEY.session); } catch (e) { /* ignore */ }
  }

  /* ── API ──────────────────────────────────────────────── */
  function api(path, options) {
    options = options || {};
    if (!baseUrl() || PLACEHOLDER.test(String(CFG.RELAY_URL || "YOUR_"))) {
      return Promise.reject(appError("setup", "RELAY_URL이 설정되지 않았습니다"));
    }
    var headers = { Accept: "application/json" };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    var session = state.session || readSession();
    if (session) headers.Authorization = "Bearer " + session.token;

    return fetch(baseUrl() + path, {
      method: options.method || "GET",
      headers: headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      cache: "no-store",
      redirect: "follow",
    }).then(function (res) {
      if (res.status === 401) {
        clearSession();
        showLogin("세션이 만료됐어요. 다시 로그인해 주세요.");
        throw appError("auth", "unauthorized", 401);
      }
      if (!res.ok) {
        return res.text().then(function (text) {
          var detail = "";
          try { detail = JSON.parse(text).detail || ""; } catch (e) { detail = ""; }
          if (typeof detail !== "string") {
            try { detail = JSON.stringify(detail); } catch (e2) { detail = ""; }
          }
          throw appError("api", detail || ("요청 실패 (" + res.status + ")"), res.status);
        });
      }
      return res.json();
    }).catch(function (err) {
      if (err && err.kind) throw err;
      throw appError("network", "서버에 연결하지 못했어요");
    });
  }

  /* ── 로그인 화면 ──────────────────────────────────────── */
  function showLogin(note) {
    stopTimers();
    closeOsil();
    $("#main-view").hidden = true;
    $("#login-view").hidden = false;
    var noteNode = $("#login-note");
    if (note) {
      noteNode.textContent = note;
      noteNode.hidden = false;
    } else {
      noteNode.hidden = true;
      noteNode.textContent = "";
    }
    mountGoogleButton();
  }

  function setupNotice() {
    var box = el("div", "login__note");
    box.style.color = "#5b6068";
    box.style.background = "#f3f5f8";
    box.style.borderColor = "#e6e8ec";
    box.textContent =
      "설정이 필요합니다 — config.js 의 GOOGLE_CLIENT_ID 와 RELAY_URL 을 채운 뒤 다시 열어 주세요.";
    return box;
  }

  function mountGoogleButton() {
    var holder = $("#gsi-button");
    holder.textContent = "";
    if (!isConfigured()) {
      holder.appendChild(setupNotice());
      return;
    }
    var mounted = false;
    function tryMount() {
      if (mounted) return true;
      if (!window.google || !window.google.accounts || !window.google.accounts.id) return false;
      try {
        window.google.accounts.id.initialize({
          client_id: CFG.GOOGLE_CLIENT_ID,
          callback: onCredential,
          auto_select: false,
          ux_mode: "popup",
        });
        window.google.accounts.id.renderButton(holder, {
          type: "standard",
          theme: "outline",
          size: "large",
          text: "signin_with",
          shape: "pill",
          locale: "ko",
          width: 240,
        });
        mounted = true;
      } catch (e) {
        return false;
      }
      return true;
    }
    if (tryMount()) return;
    var tries = 0;
    var timer = setInterval(function () {
      tries += 1;
      if (tryMount() || tries > 40) {
        clearInterval(timer);
        if (!mounted) {
          var box = el("div", "login__note", "구글 로그인을 불러오지 못했어요. 새로고침해 주세요.");
          holder.appendChild(box);
        }
      }
    }, 250);
  }

  // A separate normal Google session for personal features. Never forward the chat token.
  const officeOrigin="https://ai-office-relay-znci.onrender.com";
  async function officeLogin(credential,user){
    try{
      const r=await fetch(officeOrigin+"/api/auth/google",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id_token:credential}),credentials:"omit",cache:"no-store",redirect:"error",signal:AbortSignal.timeout(14000)});
      if(!r.ok)return;
      const d=await r.json();
      if(d.email===user.email&&d.token&&state.session===user){
        user.officeToken=d.token;
        sessionStorage.setItem(KEY.session,JSON.stringify(user));
      }
    }catch{}
  }
  window.officeCall=async function(route,body){
    const s=state.session;
    if(!s||!s.officeToken||s.expiresAt<Date.now())throw appError("auth","로그인 필요",401);
    if(!["planner","feed","erp","wang/desk","wang/duet"].includes(route))throw Error();
    const r=await fetch(officeOrigin+"/api/office/"+route,{method:body?"POST":"GET",headers:{Authorization:"Bearer "+s.officeToken,...(body?{"Content-Type":"application/json"}:{})},body:body?JSON.stringify(body):undefined,cache:"no-store",redirect:"error",credentials:"omit",signal:AbortSignal.timeout(20000)});
    if(!r.ok)throw appError("api","조회 실패",r.status);
    const x=await r.json();
    if(state.session!==s)throw Error();
    return x;
  };
  function onCredential(response) {
    if (!response || !response.credential) return;
    api("/api/auth/google", { method: "POST", body: { id_token: response.credential } })
      .then(async function (data) {
        const user=state.session=saveSession(data);
        await officeLogin(response.credential,user);
        if(state.session===user)enterApp();
      })
      .catch(function (err) {
        if (err.kind === "setup") showLogin("RELAY_URL이 설정되지 않았습니다.");
        else if (err.kind === "auth") showLogin("구글 인증에 실패했어요. 다시 시도해 주세요.");
        else if (err.kind === "api") showLogin(err.message);
        else showLogin("로그인 중 문제가 생겼어요. 잠시 뒤 다시 시도해 주세요.");
      });
  }

  /* ── 화면 전환 ────────────────────────────────────────── */
  function enterApp() {
    chooseDirect("wang");
    $("#login-view").hidden = true;
    $("#main-view").hidden = false;
    $("#who").textContent = (state.session && state.session.email) || "";
    setTab("instruct");
    setTarget(state.target);
    setParticipants(state.agents);
    setMode(state.mode);
    setTurns(state.turns);
    startTimers();
  }

  function setTab(tab) {
    state.tab = (tab === "room" || tab === "usage" || tab === "osil") ? tab : "instruct";
    try { sessionStorage.setItem(KEY.tab, state.tab); } catch (e) { /* ignore */ }
    var buttons = document.querySelectorAll(".tabs__btn");
    for (var i = 0; i < buttons.length; i += 1) {
      var active = buttons[i].getAttribute("data-tab") === state.tab;
      buttons[i].classList.toggle("is-active", active);
      buttons[i].setAttribute("aria-selected", active ? "true" : "false");
    }
    $("#panel-instruct").hidden = state.tab !== "instruct";
    $("#panel-room").hidden = state.tab !== "room";
    $("#panel-usage").hidden = state.tab !== "usage";
    $("#panel-osil").hidden = state.tab !== "osil";
    $("#main-view").classList.toggle("is-osil", state.tab === "osil");
    if (state.tab === "instruct") pollInstruct();
    else if (state.tab === "room") pollRoom();
    else if (state.tab === "osil") openOsil(osilPage);
    else pollUsage();
  }

  /* ── 오실장 비서실 ────────────────────────────────────── */
  /* 화면은 오실장이 만든 그대로다. 로그인 정보에 손대지 못하게 격리된 칸(sandbox)에서 열고,
     그 칸이 못 쓰는 저장소(메모·모션 설정)만 여기서 대신 읽고 써 준다. */
  var OSIL_KEYS = ["osiljang-memo-v1", "osiljang-motion"];
  var OSIL_HOME = "https://harryseung-svg.github.io/osiljang-office/";
  var osilPage = "home";
  var osilTurn = 0;

  function osilStored() {
    var out = {};
    OSIL_KEYS.forEach(function (key) {
      try {
        var value = localStorage.getItem(key);
        if (value !== null) out[key] = value;
      } catch (e) { /* ignore */ }
    });
    return out;
  }

  /* 칸 안에서 가장 먼저 도는 코드. */
  function osilShim(stored, home) {
    var send = function (data) { window.parent.postMessage(data, "*"); };
    var store = {
      getItem: function (k) { return Object.prototype.hasOwnProperty.call(stored, k) ? stored[k] : null; },
      setItem: function (k, v) { stored[k] = String(v); send({ osil: "save", key: String(k), value: String(v) }); },
      removeItem: function (k) { delete stored[k]; },
    };
    Object.defineProperty(window, "localStorage", { value: store, configurable: true });
    document.addEventListener("click", function (event) {
      var link = event.target.closest && event.target.closest("a[href]");
      if (!link) return;
      var href = link.getAttribute("href");
      if (href.indexOf(home) === 0) {
        event.preventDefault();
        var rest = href.slice(home.length);
        try { rest = decodeURIComponent(rest); } catch (e) { /* ignore */ }
        send({ osil: "open", page: rest.indexOf("작업현황") >= 0 ? "work" : "home" });
      } else if (/^https?:/i.test(href)) {
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      }
    }, true);
  }

  function osilDocument(html) {
    var json = function (value) { return JSON.stringify(value).replace(/</g, "\\u003c"); };
    var head = "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; " +
      "script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'\">" +
      "<script>(" + osilShim.toString() + ")(" + json(osilStored()) + "," + json(OSIL_HOME) + ")<\/script>";
    var at = html.search(/<head[^>]*>/i);
    if (at < 0) return head + html;
    at = html.indexOf(">", at) + 1;
    return html.slice(0, at) + head + html.slice(at);
  }

  function onOsilMessage(event) {
    if (event.source !== $("#osil-frame").contentWindow || !event.data) return;
    if (event.data.osil === "open") {
      openOsil(event.data.page);
    } else if (event.data.osil === "save" && OSIL_KEYS.indexOf(event.data.key) >= 0 &&
               typeof event.data.value === "string" && event.data.value.length <= 200000) {
      try { localStorage.setItem(event.data.key, event.data.value); } catch (e) { toast("메모를 저장하지 못했어요"); }
    }
  }

  function closeOsil() {
    osilTurn += 1;
    $("#osil-frame").hidden = true;
    $("#osil-frame").srcdoc = "";
  }

  function openOsil(page) {
    osilPage = page === "work" ? "work" : "home";
    var turn = osilTurn += 1;
    var frame = $("#osil-frame");
    var note = $("#osil-note");
    document.querySelectorAll("#osil-pages [data-osil]").forEach(function (button) {
      button.classList.toggle("is-active", button.getAttribute("data-osil") === osilPage);
    });
    frame.hidden = true;
    note.hidden = false;
    note.textContent = "불러오는 중…";
    api("/api/osil/" + osilPage).then(function (data) {
      if (turn !== osilTurn) return;
      frame.srcdoc = osilDocument(String(data.html || ""));
      frame.hidden = false;
      note.hidden = true;
    }).catch(function (err) {
      if (turn !== osilTurn) return;
      note.textContent = err.message || "오실장 화면을 불러오지 못했어요";
    });
  }
  /* ── 받는 AI 선택 ─────────────────────────────────────── */
  function setTarget(target) {
    state.target = TARGETS.indexOf(target) >= 0 ? target : "pickle";
    try { sessionStorage.setItem(KEY.target, state.target); } catch (e) { /* ignore */ }
    renderTargets();
    updateComposerHint();
  }

  function renderTargets() {
    var buttons = document.querySelectorAll("[data-target]");
    for (var i = 0; i < buttons.length; i += 1) {
      buttons[i].classList.toggle(
        "is-active",
        buttons[i].getAttribute("data-target") === state.target
      );
    }
  }

  const directAgents=['muse','pickle','claude-duet','dot'];
  let direct='wang';
  function chooseDirect(id){
    direct=directAgents.includes(id)||id==='all'?id:'wang';
    const isW=direct==='wang', title=isW?'왕실장':direct==='all'?'비서 4명':targetMeta(direct).short;
    document.querySelectorAll('#target-picks [data-direct]').forEach(b=>{
      const on=b.dataset.direct===direct;
      b.classList.toggle('is-active',on);
      b.setAttribute('aria-pressed',String(on));
      if(b.dataset.direct==='wang')b.style.cssText=on?'background:#ffda77;color:#302402;border-color:#ffda77;font-weight:750':'';
    });
    const select=$('#instruct-form .task-scope');
    select.hidden=isW;select.disabled=isW;
    $('#instruct-input').placeholder=title+'에게 '+(isW?'지시할 내용을 입력하세요':'질문하세요');
    $('#instruct-hint').textContent=isW?'왕실장 전용 · 답변은 상단 왕실장에서 확인 · 민감정보 입력 금지':direct==='all'?'뮤즈 · 오실장 · 듀실장 · Dot에게 각각 전달':title+'에게만 전달';
    const send=$('#instruct-send');
    send.textContent=isW?'지시 보내기':title+' 전송';
    send.setAttribute('aria-label',isW?'왕실장 지시 보내기':title+' 전송');
    send.style.cssText=isW?'background:#ffda77;color:#302402;padding:0 12px':'padding:0 10px';
  }

  /* ── 자동 회의 참가자 ─────────────────────────────────── */
  function normalizeAgents(list) {
    var clean = [];
    AGENTS.forEach(function (agent) {
      if (list && list.indexOf(agent) >= 0) clean.push(agent);
    });
    return clean;
  }

  function setParticipants(list) {
    var clean = normalizeAgents(list);
    if (clean.length < 2) return false;
    state.agents = clean;
    try { sessionStorage.setItem(KEY.agents, JSON.stringify(clean)); } catch (e) { /* ignore */ }
    renderParticipants();
    updateComposerHint();
    return true;
  }

  function toggleParticipant(agent) {
    if (!AGENT_META[agent]) return;
    var next = state.agents.slice();
    var index = next.indexOf(agent);
    if (index >= 0) {
      if (next.length <= 2) {
        toast("참가 AI는 두 명 이상이어야 해요");
        return;
      }
      next.splice(index, 1);
    } else {
      next.push(agent);
    }
    setParticipants(next);
  }

  function renderParticipants() {
    var buttons = document.querySelectorAll("#meeting-picks [data-agent]");
    for (var i = 0; i < buttons.length; i += 1) {
      buttons[i].classList.toggle(
        "is-active",
        state.agents.indexOf(buttons[i].getAttribute("data-agent")) >= 0
      );
    }
    var presets = document.querySelectorAll("#meeting-presets [data-preset]");
    var isPair = state.agents.length === 2 &&
      state.agents.indexOf("muse") >= 0 && state.agents.indexOf("pickle") >= 0;
    for (var j = 0; j < presets.length; j += 1) {
      var key = presets[j].getAttribute("data-preset");
      var active = (key === "pair" && isPair) || (key === "all" && state.agents.length === AGENTS.length);
      presets[j].classList.toggle("is-active", active);
    }
  }

  function applyPreset(preset) {
    if (preset === "all") setParticipants(AGENTS.slice());
    else setParticipants(["muse", "pickle"]);
  }

  /* ── 모드 / 턴 ────────────────────────────────────────── */
  function setMode(mode) {
    state.mode = mode === "meeting" ? "meeting" : "single";
    try { sessionStorage.setItem(KEY.mode, state.mode); } catch (e) { /* ignore */ }
    var buttons = document.querySelectorAll("#mode-seg .seg__btn");
    for (var i = 0; i < buttons.length; i += 1) {
      buttons[i].classList.toggle("is-active", buttons[i].getAttribute("data-mode") === state.mode);
    }
    $("#meeting-setup").hidden = state.mode !== "meeting";
    $("#turn-pills").hidden = state.mode !== "meeting";
    $("#room-target-row").hidden = state.mode !== "single";
    updateComposerHint();
  }

  function setTurns(turns) {
    var allowed = [4, 6, 8, 12];
    var value = allowed.indexOf(Number(turns)) >= 0 ? Number(turns) : 4;
    state.turns = value;
    try { sessionStorage.setItem(KEY.turns, String(value)); } catch (e) { /* ignore */ }
    var pills = document.querySelectorAll("#turn-pills .pill");
    for (var i = 0; i < pills.length; i += 1) {
      pills[i].classList.toggle("is-active", Number(pills[i].getAttribute("data-turns")) === value);
    }
    updateComposerHint();
  }

  function agentNames(list) {
    return list.map(function (agent) {
      return (AGENT_META[agent] || { short: agent }).short;
    }).join(" → ");
  }

  /* 받침에 따라 '이/가'를 붙입니다 (오실장이 / 뮤즈가 / 듀실장이). */
  function subjectParticle(name) {
    var text = String(name || "").trim();
    var last = text.slice(-1);
    var code = last.charCodeAt(0);
    if (code >= 0xac00 && code <= 0xd7a3) {
      return text + ((code - 0xac00) % 28 === 0 ? "가" : "이");
    }
    if (/[a-z]/i.test(last)) return text + "이";
    return text + "가";
  }

  function updateComposerHint() {
    var input = $("#room-input");
    var hint = $("#composer-hint");
    if (!input || !hint) return;
    if (state.mode === "meeting") {
      input.placeholder = "회의 안건을 적어주세요 (" + state.turns + "턴)";
      hint.textContent = "자동 회의 " + state.turns + "턴 · " +
        state.agents.length + "명(" + agentNames(state.agents) + ")이 차례로 답합니다";
    } else {
      if (state.target === "all") {
        input.placeholder = "네 비서에게 함께 물어보세요";
        hint.textContent = "1회 질문 · 네 비서가 각각 따로 답합니다";
      } else {
        var meta = targetMeta(state.target);
        input.placeholder = meta.name + "에게 물어보세요";
        hint.textContent = "1회 질문 · " + subjectParticle(meta.name) + " 답합니다";
      }
    }
  }

  /* ── 상태 표시 ────────────────────────────────────────── */
  function setStatus(which, pendingCount, kind) {
    var bar = which === "room" ? $("#room-status") : $("#instruct-status");
    var text = which === "room" ? $("#room-status-text") : $("#instruct-status-text");
    bar.classList.remove("is-waiting", "is-live", "is-error");
    var at = which === "room" ? state.lastRoomAt : state.lastInstructAt;
    if (kind === "error") {
      bar.classList.add("is-error");
      text.textContent = "연결이 끊겼어요 · 다시 시도합니다";
    } else if (pendingCount > 0) {
      bar.classList.add("is-waiting");
      text.textContent = "다음 답변을 기다려요 · 대기 " + pendingCount;
    } else {
      bar.classList.add("is-live");
      text.textContent = at ? ("대기 중 · " + fmtTime(at) + " 동기화") : "대기 중";
    }
  }

  /* ── 비서실 지시 ──────────────────────────────────────── */
  function isInstructItem(item) {
    if (item.meeting_id) return false;
    return AGENTS.includes(item.agent || SOURCE_AGENT[item.source]);
  }

  function pollInstruct() {
    return Promise.all([
      api("/api/muse-chat/pending"),
      api("/api/muse-chat/replies?limit=60"),
    ]).then(function (results) {
      var pending = (results[0] && results[0].items) || [];
      var done = (results[1] && results[1].items) || [];
      var merged = pending.concat(done).filter(isInstructItem);
      merged.sort(function (a, b) {
        return String(a.created_at).localeCompare(String(b.created_at));
      });
      state.instructItems = merged;
      state.lastInstructAt = new Date().toISOString();
      renderInstruct();
      var waiting = merged.filter(function (item) { return item.status === "pending"; }).length;
      setStatus("instruct", waiting);
      renderPendingChips(merged);
      wang?.draw(true);
    }).catch(function (err) {
      if (err.kind === "auth" || err.kind === "setup") return;
      wang?.draw(false);
      setStatus("instruct", 0, "error");
    });
  }

  function renderInstruct() {
    var list = $("#instruct-list");
    list.textContent = "";
    var items = state.instructItems.slice();
    if (!items.length) {
      var empty = el("div", "empty");
      empty.appendChild(el("span", "empty__big", "🗒️"));
      empty.appendChild(document.createTextNode("보낸 지시와 답변이 여기에 쌓입니다."));
      list.appendChild(empty);
      return;
    }
    items.reverse(); /* 최신이 위로 */
    for (var i = 0; i < items.length; i += 1) list.appendChild(instructCard(items[i]));
  }

  function instructCard(item) {
    var meta = metaOf(item);
    var card = el("article", "card");
    card.dataset.itemId = item.id;

    var head = el("div", "card__head");
    var chip = el("span", "chip chip--" + meta.cls, meta.avatar + " " + meta.name + "에게");
    head.appendChild(chip);
    head.appendChild(el("span", "card__time", fmtTime(item.created_at)));
    card.appendChild(head);

    card.appendChild(el("p", "card__q", cleanTopic(item.message, false)));

    if (item.status === "done" && item.reply) {
      var answer = el("div", "card__answer");
      answer.appendChild(el("span", "card__who chip--" + meta.cls, meta.avatar + " " + meta.name));
      answer.appendChild(el("p", "card__a", String(item.reply).trim()));
      card.appendChild(answer);
      if (!item.acked && !state.acked.has(item.id)) observeForAck(card, item.id);
    } else {
      card.appendChild(el("p", "card__pending", meta.short + " 답변을 기다려요"));
    }
    return card;
  }

  function observeForAck(node, itemId) {
    if (!("IntersectionObserver" in window)) {
      ackItem(itemId);
      return;
    }
    if (!state.observer) {
      state.observer = new IntersectionObserver(function (entries) {
        for (var i = 0; i < entries.length; i += 1) {
          var entry = entries[i];
          if (!entry.isIntersecting) continue;
          var id = entry.target.dataset.itemId;
          state.observer.unobserve(entry.target);
          if (id) ackItem(id);
        }
      }, { threshold: 0.6 });
    }
    state.observer.observe(node);
  }

  function ackItem(itemId) {
    if (!itemId || state.acked.has(itemId)) return;
    state.acked.add(itemId);
    api("/api/muse-chat/ack", { method: "POST", body: { id: itemId } }).catch(function () {
      state.acked.delete(itemId);
    });
  }

  function addScope(form) {
    var select = document.createElement("select");
    select.className = "task-scope";
    select.setAttribute("aria-label", "업무 분류");
    select.style.cssText = "font:inherit;font-size:14px;color:inherit;background:transparent;border:1px solid #888;border-radius:8px;padding:6px;max-width:100%;margin-bottom:6px";
    [["", "업무 분류 선택 · 민감정보 입력 금지"], ["general", "일반 · 외부 AI 전달 가능"], ["company", "회사 · 내부 전용"], ["personal", "개인 · 오실장 전용"]].forEach(function (pair) {
      select.add(new Option(pair[1], pair[0]));
    });
    form.insertBefore(select, form.firstChild);
  }

  function selectedScope(input) {
    var select = input.form.querySelector(".task-scope");
    if (!select || !/^(general|company|personal)$/.test(select.value)) {
      toast("발송 전에 업무 분류를 선택하세요");
      if (select) select.focus();
      return null;
    }
    return select;
  }

  function sendInstruct(event) {
    event.preventDefault();
    if (state.sending) return;
    var input = $("#instruct-input");
    var text = input.value.trim();
    if (!text) return;
    if(direct==='wang'){
      if(!wang){toast('왕실장 화면을 준비 중입니다.');return}
      wang.compose(input,true);return;
    }
    if(wang && /왕\s*실장/.test(text)){
      const recipient=direct==='all'?'비서 4명':targetMeta(direct).name;
      if(!confirm('현재 받는 AI는 '+recipient+'입니다. 왕실장에게는 전달되지 않습니다.\n\n현재 수신자에게 보내려면 확인을 누르세요. 취소하면 전송 없이 왕실장 지시 화면을 엽니다.')){
        wang.compose(input);
        return;
      }
    }
    var scope = selectedScope(input);
    if (!scope) return;
    const recipients=direct==='all'?directAgents.slice():[direct];
    if(!recipients.every(x=>directAgents.includes(x)))return;
    if(recipients.length>1&&scope.value!=='general'){toast('비서 4명에게는 일반 업무만 보낼 수 있습니다.');return}
    state.sending=true;
    input.readOnly=true;
    $("#instruct-send").disabled=true;
    Promise.allSettled(recipients.map(target=>api("/api/muse-chat/send", {
      method:"POST",body:{domain_scope:scope.value,message:text,target,meeting_turns:1}
    }))).then(results=>{
      const failed=recipients.filter((_,i)=>results[i].status==='rejected');
      if(failed.length<recipients.length){
        scope.value='';input.value='';autoGrow(input);pollInstruct();
      }
      if(failed.length)toast('전달 미확인 · '+failed.map(x=>targetMeta(x).short).join(', '));
      else toast(recipients.length+'명에게 전달했습니다.');
    }).finally(()=>{state.sending=false;input.readOnly=false;$("#instruct-send").disabled=false});
  }

  /* ── 에이전트 채팅방 ──────────────────────────────────── */
  function pollRoom() {
    return api("/api/agent-chat/feed?limit=100").then(function (data) {
      state.roomItems = ((data && data.items) || []).filter(x=>agentKeyOf(x)!=="foresco-chief");
      state.lastRoomAt = new Date().toISOString();
      renderRoom();
      renderPendingChips(state.roomItems);
      setStatus("room", Number(data && data.pending) || 0);
    }).catch(function (err) {
      if (err.kind === "auth" || err.kind === "setup") return;
      setStatus("room", 0, "error");
    });
  }

  /* 비서별 대기 현황 — 어느 AI가 아직 답하지 않았는지 */
  function renderPendingChips(items) {
    var box = $("#room-pending");
    if (!box) return;
    var counts = {};
    (items || []).forEach(function (item) {
      if (item.status !== "pending") return;
      var key = agentKeyOf(item);
      counts[key] = (counts[key] || 0) + 1;
    });
    box.textContent = "";
    var any = false;
    AGENTS.forEach(function (agent) {
      if (!counts[agent]) return;
      any = true;
      var meta = AGENT_META[agent];
      var chip = el("span", "pchip pchip--" + meta.cls);
      chip.appendChild(el("span", "pchip__dot"));
      chip.appendChild(document.createTextNode(meta.avatar + " " + meta.short + " " + counts[agent]));
      box.appendChild(chip);
    });
    box.hidden = !any;
  }

  function renderRoom() {
    var list = $("#room-list");
    var nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 90;
    var items = state.roomItems.filter(function (item) { return !state.hidden.has(item.id); });

    list.textContent = "";
    if (!items.length) {
      var empty = el("div", "empty");
      empty.appendChild(el("span", "empty__big", "🤝"));
      empty.appendChild(document.createTextNode(
        state.hidden.size ? "화면을 정리했어요. ‘되돌리기’로 다시 볼 수 있습니다."
                          : "아직 대화가 없어요. 아래에 지시를 적어 보세요."
      ));
      list.appendChild(empty);
      updateRoomTools();
      return;
    }

    for (var i = 0; i < items.length; i += 1) {
      var item = items[i];
      var done = item.status === "done";
      var isMeeting = Boolean(item.meeting_id);
      var turn = Number(item.turn_index || 1);
      var max = Number(item.max_turns || 1);
      var meta = metaOf(item);

      if (isMeeting && turn >= 2) {
        list.appendChild(meetingBadge(item, meta, done, turn >= max));
        if (done && turn >= max && item.reply) {
          list.appendChild(agentBubble(meta, String(item.reply).trim(), item.replied_at));
        }
        continue;
      }

      /* 1턴(또는 1회 질문): 보낸 사람 = 나 */
      list.appendChild(userBubble(item, isMeeting ? { turn: turn, max: max } : null));
      if (done && item.reply) {
        list.appendChild(agentBubble(meta, String(item.reply).trim(), item.replied_at));
      } else if (!done) {
        list.appendChild(typingBubble(meta));
      }
    }

    updateRoomTools();
    if (nearBottom) list.scrollTop = list.scrollHeight;
  }

  function userBubble(item, meeting) {
    var wrap = el("div", "msg msg--right");
    var body = el("div", "msg__body");

    var meta = el("div", "msg__meta");
    if (meeting) meta.appendChild(el("span", "meeting-chip", "회의 " + meeting.turn + "/" + meeting.max));
    meta.appendChild(el("span", "msg__time", fmtTime(item.created_at)));
    body.appendChild(meta);

    var text = cleanTopic(item.message, Boolean(item.meeting_id));
    body.appendChild(el("div", "bubble bubble--user", text));
    wrap.appendChild(body);
    wrap.appendChild(el("div", "avatar", "🙋"));
    return wrap;
  }

  function agentBubble(meta, text, at) {
    var wrap = el("div", "msg msg--left");
    var body = el("div", "msg__body");
    body.appendChild(el("div", "msg__name", meta.name));
    body.appendChild(el("div", "bubble " + meta.bubble, text));
    if (at) body.appendChild(el("span", "msg__time", fmtTime(at)));
    wrap.appendChild(el("div", "avatar", meta.avatar));
    wrap.appendChild(body);
    return wrap;
  }

  function typingBubble(meta) {
    var wrap = el("div", "msg msg--left");
    var body = el("div", "msg__body");
    body.appendChild(el("div", "msg__name", meta.name));
    var bubble = el("div", "bubble " + meta.bubble);
    var dots = el("span", "typing");
    dots.appendChild(el("i"));
    dots.appendChild(el("i"));
    dots.appendChild(el("i"));
    bubble.appendChild(dots);
    body.appendChild(bubble);
    wrap.appendChild(el("div", "avatar", meta.avatar));
    wrap.appendChild(body);
    return wrap;
  }

  function meetingBadge(item, meta, done, final) {
    var badge = el("div", "meeting-badge meeting-badge--" + meta.cls);
    var label;
    if (!done) label = "🤝 회의 " + item.turn_index + "/" + item.max_turns + " · " + meta.name + "에게 전달 중";
    else if (final) label = "🏁 회의 " + item.turn_index + "/" + item.max_turns + " · " + meta.name + " 최종 답변";
    else label = "🤝 회의 " + item.turn_index + "/" + item.max_turns + " · " + meta.name + " 답변 완료";
    badge.textContent = label;
    var group = (item.participants || []).map(function (agent) {
      return (AGENT_META[agent] || { name: agent }).name;
    });
    if (group.length) badge.title = label + " · 참가: " + group.join(", ");
    return badge;
  }

  function updateRoomTools() {
    $("#room-restore").hidden = state.hidden.size === 0;
    $("#room-clear").disabled = state.roomItems.length === 0;
  }

  function clearRoom() {
    state.roomItems.forEach(function (item) { state.hidden.add(item.id); });
    persistHidden();
    renderRoom();
    toast("화면만 정리했어요 · 서버 기록은 그대로입니다");
  }

  function restoreRoom() {
    state.hidden.clear();
    persistHidden();
    renderRoom();
    toast("정리 전으로 되돌렸어요");
  }

  function persistHidden() {
    try {
      sessionStorage.setItem(KEY.hidden, JSON.stringify(Array.from(state.hidden)));
    } catch (e) { /* ignore */ }
  }

  function loadHidden() {
    try {
      var raw = sessionStorage.getItem(KEY.hidden);
      var ids = raw ? JSON.parse(raw) : [];
      if (Array.isArray(ids)) ids.forEach(function (id) { state.hidden.add(id); });
    } catch (e) { /* ignore */ }
  }

  function sendRoom(event) {
    event.preventDefault();
    if (state.sending) return;
    var input = $("#room-input");
    var text = input.value.trim();
    if (!text) return;
    var scope = selectedScope(input);
    if (!scope) return;
    var isMeeting = state.mode === "meeting";
    var turns = isMeeting ? state.turns : 1;
    var body = { domain_scope: scope.value, message: text, meeting_turns: turns };
    if (isMeeting) {
      if (state.agents.length < 2) { toast("참가 AI를 두 명 이상 골라 주세요"); return; }
      body.participants = state.agents.slice();
    } else {
      if(state.target==='all'&&scope.value!=='general'){toast('비서 4명에게는 일반 업무만 보낼 수 있습니다.');return}
      body.target = state.target;
    }

    state.sending = true;
    $("#room-send").disabled = true;
    const payloads=body.target==='all'?directAgents.map(target=>({...body,target})):[body];
    Promise.allSettled(payloads.map(data=>api("/api/muse-chat/send",{method:"POST",body:data})))
      .then(results=>{
        const failed=payloads.filter((_,i)=>results[i].status==='rejected');
        if(failed.length){
          if(failed.length<results.length){input.value='';autoGrow(input);pollRoom()}
          throw Error('전달 미확인 · '+failed.map(v=>v.target?targetMeta(v.target).short:'회의').join(', '));
        }
      })
      .then(function () {
        scope.value = "";
      input.value = "";
        autoGrow(input);
        if (isMeeting) toast("자동 회의 " + turns + "턴 시작 · 참가 " + state.agents.length + "명");
        else if (state.target === "all") toast("네 비서에게 보냈어요");
        return pollRoom();
      }).catch(function (err) {
        toast(err.kind === "setup" ? "RELAY_URL이 설정되지 않았습니다" : (err.message || "보내지 못했어요"));
      }).then(function () {
        state.sending = false;
        $("#room-send").disabled = false;
      });
  }

  /* ── 토큰 · 비용 통합관리 ─────────────────────────────── */
  var USAGE_PERIODS = ["daily", "monthly", "cumulative"];

  function isUnknown(v) {
    return v === null || v === undefined || (typeof v === "number" && !isFinite(v));
  }

  function unverifiedBadge(text) {
    return el("span", "unverified", text || "미확인");
  }

  function fmtInt(v) {
    if (isUnknown(v)) return null;
    try { return Number(v).toLocaleString("ko-KR"); } catch (e) { return String(v); }
  }

  function fmtUsd(v) {
    if (isUnknown(v)) return null;
    var n = Number(v);
    if (!n) return "$0.00";
    if (Math.abs(n) < 0.01) return "$" + n.toFixed(4);
    return "$" + n.toFixed(2);
  }

  function emptyUsageTotals() {
    return {
      input_tokens: null, output_tokens: null,
      cache_read_tokens: null, cache_write_tokens: null,
      total_tokens: null, cost_usd: null,
      payg_api_usd: null, subscription_usd: null,
      unverified: true,
    };
  }

  function setUsagePeriod(period) {
    state.usagePeriod = USAGE_PERIODS.indexOf(period) >= 0 ? period : "daily";
    try { sessionStorage.setItem(KEY.usagePeriod, state.usagePeriod); } catch (e) { /* ignore */ }
    var buttons = document.querySelectorAll("#usage-period-seg .seg__btn");
    for (var i = 0; i < buttons.length; i += 1) {
      buttons[i].classList.toggle(
        "is-active",
        buttons[i].getAttribute("data-period") === state.usagePeriod
      );
    }
    if (state.usage) renderUsage();
  }

  function setUsageStatus(kind, text) {
    var bar = $("#usage-status");
    var label = $("#usage-status-text");
    if (!bar || !label) return;
    bar.classList.remove("is-live", "is-error");
    if (kind === "error") bar.classList.add("is-error");
    else bar.classList.add("is-live");
    label.textContent = text;
  }

  function pollUsage() {
    return api("/api/usage").then(function (data) {
      state.usage = data || null;
      state.usageAt = new Date().toISOString();
      renderUsage();
      setUsageStatus("live", "토큰·비용 동기화 · " + fmtTime(state.usageAt));
    }).catch(function (err) {
      if (err.kind === "auth" || err.kind === "setup") return;
      setUsageStatus("error", "연결이 끊겼어요 · 다시 시도합니다");
    });
  }

  function usageViewForPeriod(data) {
    var period = state.usagePeriod;
    if (period === "daily") {
      var daily = data.daily || [];
      var latest = daily.length ? daily[daily.length - 1] : null;
      return {
        totals: latest ? latest.totals : emptyUsageTotals(),
        label: latest ? (latest.date + " (KST)") : "기록 없음",
      };
    }
    if (period === "monthly") {
      var monthly = data.monthly || [];
      var latestMonth = monthly.length ? monthly[monthly.length - 1] : null;
      return {
        totals: latestMonth ? latestMonth.totals : emptyUsageTotals(),
        label: latestMonth ? (latestMonth.month + " (KST)") : "기록 없음",
      };
    }
    var cum = data.cumulative || {};
    var from = cum.from || data.tracking_start || "—";
    var to = cum.to || "—";
    return {
      totals: cum.totals || emptyUsageTotals(),
      label: from + " ~ " + to,
    };
  }

  function renderUsageBudget(budget) {
    budget = budget || {};
    var cap = Number(budget.monthly_cap_usd || 20);
    var warn = Number(budget.warn_threshold_usd || 16);
    var payg = isUnknown(budget.current_month_payg_usd) ? null : Number(budget.current_month_payg_usd);
    var percent = isUnknown(budget.percent) ? null : Number(budget.percent);
    var status = budget.status || "ok";

    var gauge = $("#usage-gauge");
    var fill = $("#usage-gauge-fill");
    gauge.classList.remove("is-warn", "is-exceeded");
    if (status === "warn") gauge.classList.add("is-warn");
    if (status === "exceeded") gauge.classList.add("is-exceeded");
    var width = percent === null ? 0 : Math.max(0, Math.min(100, percent));
    fill.style.width = width + "%";
    gauge.setAttribute("aria-valuenow", String(Math.round(width)));

    $("#usage-budget-sub").textContent =
      (budget.month || budget.current_month || "") + " · 상한 $" + cap.toFixed(2) +
      " · 경고 $" + warn.toFixed(2);

    var paygNode = $("#usage-payg");
    paygNode.textContent = "";
    if (payg === null) paygNode.appendChild(unverifiedBadge("미확인"));
    else paygNode.textContent = fmtUsd(payg);
    $("#usage-remaining").textContent = isUnknown(budget.remaining_usd) ? "—" : fmtUsd(budget.remaining_usd);
    $("#usage-percent").textContent = percent === null ? "—" : percent.toFixed(1) + "%";

    var banner = $("#usage-banner");
    banner.classList.remove("is-warn", "is-exceeded");
    if (status === "exceeded") {
      banner.hidden = false;
      banner.classList.add("is-exceeded");
      banner.textContent = "⛔ 월 추가 API 비용 $" + cap.toFixed(2) + " 상한 도달 — 추가 API 호출 중단 상태입니다.";
    } else if (status === "warn") {
      banner.hidden = false;
      banner.classList.add("is-warn");
      banner.textContent = "⚠️ 월 추가 API 비용이 80% ($" + warn.toFixed(2) + ")를 넘었습니다. 남은 한도 " +
        (isUnknown(budget.remaining_usd) ? "—" : fmtUsd(budget.remaining_usd)) + ".";
    } else {
      banner.hidden = true;
      banner.textContent = "";
    }

    $("#usage-budget-message").textContent =
      budget.message || (status === "ok" ? "한도 내" : "");
  }

  function kpiCard(label, value, sub, unknown) {
    var box = el("div", "usage-kpi");
    box.appendChild(el("span", "usage-kpi__label", label));
    var val = el("span", "usage-kpi__value");
    if (unknown || isUnknown(value)) val.appendChild(unverifiedBadge("미확인"));
    else val.textContent = value;
    box.appendChild(val);
    if (sub) box.appendChild(el("span", "usage-kpi__sub", sub));
    return box;
  }

  function renderUsageKpis(totals, label) {
    var box = $("#usage-kpis");
    box.textContent = "";
    var t = totals || {};
    $("#usage-period-sub").textContent = label || "";

    var cacheUnknown = isUnknown(t.cache_read_tokens) && isUnknown(t.cache_write_tokens);
    var cacheTotal = cacheUnknown
      ? null
      : (Number(t.cache_read_tokens || 0) + Number(t.cache_write_tokens || 0));
    var cacheSub = "읽기 " + (isUnknown(t.cache_read_tokens) ? "미확인" : fmtInt(t.cache_read_tokens)) +
      " · 쓰기 " + (isUnknown(t.cache_write_tokens) ? "미확인" : fmtInt(t.cache_write_tokens));

    box.appendChild(kpiCard("입력 토큰", fmtInt(t.input_tokens), null, isUnknown(t.input_tokens)));
    box.appendChild(kpiCard("출력 토큰", fmtInt(t.output_tokens), null, isUnknown(t.output_tokens)));
    box.appendChild(kpiCard("캐시 토큰", fmtInt(cacheTotal), cacheSub, cacheUnknown));
    box.appendChild(kpiCard("총 토큰", fmtInt(t.total_tokens), null, isUnknown(t.total_tokens)));
    box.appendChild(kpiCard("API 종량제 비용", fmtUsd(t.payg_api_usd), null, isUnknown(t.payg_api_usd)));
    box.appendChild(kpiCard("구독료", fmtUsd(t.subscription_usd), "확인된 구독만", isUnknown(t.subscription_usd)));
  }

  function usageTable(headers) {
    var table = document.createElement("table");
    table.className = "usage-table";
    var thead = document.createElement("thead");
    var tr = document.createElement("tr");
    for (var i = 0; i < headers.length; i += 1) tr.appendChild(el("th", null, headers[i]));
    thead.appendChild(tr);
    table.appendChild(thead);
    var tbody = document.createElement("tbody");
    table.appendChild(tbody);
    return { table: table, tbody: tbody };
  }

  function appendUsageRow(tbody, cells) {
    var tr = document.createElement("tr");
    for (var i = 0; i < cells.length; i += 1) {
      var c = cells[i];
      if (c && c.nodeType) tr.appendChild(c);
      else tr.appendChild(el("td", null, c === null || c === undefined ? "" : String(c)));
    }
    tbody.appendChild(tr);
  }

  function usageFirstCell(name, sub) {
    var td = el("td");
    td.appendChild(document.createTextNode(name));
    if (sub) td.appendChild(el("span", "usage-sub", sub));
    return td;
  }

  function usageValueCell(value, formatter) {
    var td = el("td");
    if (isUnknown(value)) td.appendChild(unverifiedBadge("미확인"));
    else td.textContent = formatter ? formatter(value) : String(value);
    return td;
  }

  function billingLabel(type) {
    if (type === "payg_api") return "API 종량제";
    if (type === "subscription") return "구독제";
    if (type === "free") return "무료";
    return "미확인";
  }

  function costCell(row) {
    var td = el("td");
    var parts = [];
    var types = row.billing_types || [];
    if (!isUnknown(row.subscription_usd) &&
        (row.subscription_usd > 0 || row.billing_type === "subscription" || types.indexOf("subscription") >= 0)) {
      parts.push("구독 " + fmtUsd(row.subscription_usd));
    }
    if (row.billing_type === "free") {
      parts.push("무료 $0.00");
    } else if (!isUnknown(row.payg_api_usd) &&
        (row.payg_api_usd > 0 || row.billing_type === "payg_api" || types.indexOf("payg_api") >= 0)) {
      parts.push("API " + fmtUsd(row.payg_api_usd));
    }
    if (!parts.length) td.appendChild(unverifiedBadge("미확인"));
    else td.textContent = parts.join(" · ");
    if (!isUnknown(row.unverified_fields) && row.unverified) {
      td.title = "미확인 항목: " + (row.unverified_fields || []).join(", ");
    }
    return td;
  }

  function statusCell(row) {
    var td = el("td");
    if (row.unverified) td.appendChild(unverifiedBadge("미확인"));
    else td.textContent = "확인";
    return td;
  }

  function renderUsageAgents(rows) {
    var box = $("#usage-agents");
    box.textContent = "";
    var built = usageTable(["비서", "과금", "모델", "입력", "출력", "캐시 R", "캐시 W", "총 토큰", "비용", "한도", "상태"]);
    for (var i = 0; i < rows.length; i += 1) {
      var row = rows[i];
      var meta = AGENT_META[row.agent] || { avatar: "🤖", name: row.display || row.agent };
      var models = (row.models || []).filter(function (m) { return m; });
      var modelText = models.length ? models.join(", ") : (row.total_tokens === null ? "모델 미확인" : "미확인");
      var billing = row.billing_type === "unknown"
        ? unverifiedBadge("미확인")
        : document.createTextNode(billingLabel(row.billing_type));
      var billingTd = document.createElement("td");
      billingTd.appendChild(billing);
      var quotaTd = document.createElement("td");
      if (isUnknown(row.quota_percent)) quotaTd.textContent = "—";
      else quotaTd.textContent = Number(row.quota_percent).toFixed(0) + "%" +
        (row.quota_note ? " (" + row.quota_note + ")" : "");
      appendUsageRow(built.tbody, [
        usageFirstCell(meta.avatar + " " + (row.display || meta.name), null),
        billingTd,
        usageFirstCell(modelText, null),
        usageValueCell(row.input_tokens, fmtInt),
        usageValueCell(row.output_tokens, fmtInt),
        usageValueCell(row.cache_read_tokens, fmtInt),
        usageValueCell(row.cache_write_tokens, fmtInt),
        usageValueCell(row.total_tokens, fmtInt),
        costCell(row),
        quotaTd,
        statusCell(row),
      ]);
    }
    box.appendChild(built.table);
  }

  function renderUsageModels(rows) {
    var box = $("#usage-models");
    box.textContent = "";
    if (!rows.length) {
      box.appendChild(el("div", "usage-empty", "아직 기록된 모델별 사용량이 없습니다 — 미확인"));
      return;
    }
    var built = usageTable(["모델", "과금", "비서", "입력", "출력", "캐시 R", "캐시 W", "총 토큰", "비용", "상태"]);
    for (var i = 0; i < rows.length; i += 1) {
      var row = rows[i];
      var billingTd = document.createElement("td");
      var types = row.billing_types || [];
      if (!types.length || (types.length === 1 && types[0] === "unknown")) {
        billingTd.appendChild(unverifiedBadge("미확인"));
      } else {
        billingTd.textContent = types.map(billingLabel).join(", ");
      }
      var agents = (row.agents || []).map(function (agent) {
        return (AGENT_META[agent] || { short: agent }).short || agent;
      }).join(", ");
      appendUsageRow(built.tbody, [
        usageFirstCell(row.display || row.model || "미확인", null),
        billingTd,
        usageFirstCell(agents || "—", null),
        usageValueCell(row.input_tokens, fmtInt),
        usageValueCell(row.output_tokens, fmtInt),
        usageValueCell(row.cache_read_tokens, fmtInt),
        usageValueCell(row.cache_write_tokens, fmtInt),
        usageValueCell(row.total_tokens, fmtInt),
        costCell(row),
        statusCell(row),
      ]);
    }
    box.appendChild(built.table);
  }

  function renderUsageHistory(data) {
    var period = state.usagePeriod;
    var rows;
    var firstHeader;
    var title;
    if (period === "daily") {
      rows = data.daily || [];
      firstHeader = "날짜";
      title = "일별 내역 (KST)";
    } else if (period === "monthly") {
      rows = data.monthly || [];
      firstHeader = "월";
      title = "월별 내역 (KST)";
    } else {
      rows = data.cumulative ? [data.cumulative] : [];
      firstHeader = "기간";
      title = "누적 내역";
    }
    $("#usage-period-title").textContent = title;
    var box = $("#usage-history");
    box.textContent = "";
    if (!rows.length) {
      box.appendChild(el("div", "usage-empty", "아직 기록된 토큰 사용량이 없습니다 — 모두 미확인 상태입니다."));
      return;
    }
    var built = usageTable([firstHeader, "입력", "출력", "캐시 R", "캐시 W", "총 토큰", "API 종량제", "구독료", "상태"]);
    for (var i = 0; i < rows.length; i += 1) {
      var row = rows[i];
      var label;
      if (period === "daily") label = row.date;
      else if (period === "monthly") label = row.month;
      else label = (row.from || "—") + " ~ " + (row.to || "—");
      var t = row.totals || emptyUsageTotals();
      var statusTd = document.createElement("td");
      if (t.unverified) statusTd.appendChild(unverifiedBadge("미확인"));
      else statusTd.textContent = "확인";
      appendUsageRow(built.tbody, [
        usageFirstCell(label, null),
        usageValueCell(t.input_tokens, fmtInt),
        usageValueCell(t.output_tokens, fmtInt),
        usageValueCell(t.cache_read_tokens, fmtInt),
        usageValueCell(t.cache_write_tokens, fmtInt),
        usageValueCell(t.total_tokens, fmtInt),
        usageValueCell(t.payg_api_usd, fmtUsd),
        usageValueCell(t.subscription_usd, fmtUsd),
        statusTd,
      ]);
    }
    box.appendChild(built.table);
  }

  function renderUsage() {
    var data = state.usage;
    if (!data) return;
    renderUsageBudget(data.budget || {});
    var view = usageViewForPeriod(data);
    renderUsageKpis(view.totals, view.label);
    renderUsageAgents(data.by_agent || []);
    renderUsageModels(data.by_model || []);
    renderUsageHistory(data);
  }

  /* ── 타이머 ───────────────────────────────────────────── */
  function mountERP(){
    const host=document.createElement("div");
    host.style.cssText="display:block;flex:none;margin:5px 10px";
    $("#pr-review").after(host);
    const root=host.attachShadow({mode:"closed"});
    root.innerHTML=`<style>
    :host{font:14px/1.5 system-ui;color:#fff}*{box-sizing:border-box}
    button{font:inherit;cursor:pointer;border:0;border-radius:12px;min-height:44px;padding:8px 14px}
    #open{display:flex;align-items:center;justify-content:space-between;gap:5px;background:#07554e;color:white;width:100%}
    #stamp{font-size:12px;color:#d6fff3}dialog{border:0;border-radius:18px;background:#f3f7f7;color:#14333c;width:min(94vw,850px);max-height:89dvh;padding:0;overflow:auto}
    dialog::backdrop{background:#061821b8}header{position:sticky;top:0;display:flex;justify-content:space-between;align-items:center;background:#10333c;color:white;padding:12px 16px}
    h2,h3{margin:0}h2{font-size:18px}header button{background:#ffffff20;color:white}
    main{padding:14px;word-break:keep-all}#cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr));gap:12px}
    section{border-radius:12px;background:white;padding:14px}article{display:grid;grid-template-columns:auto 1fr;align-items:center;border-top:1px solid #dde6e5;padding:10px 0;margin-top:6px}
    strong,i{text-align:right;font-variant-numeric:tabular-nums;font-size:18px}small,footer{color:#536971}i{color:#08786b;font:13px monospace}footer{font-size:12px}#msg{margin-bottom:12px}
    </style><button id="open"><b> SAP 경영 현황</b><span id="stamp">조회 중 ›</span></button>
    <dialog aria-label="SAP 경영 현황"><header><h2>SAP 경영 현황</h2><button id="close">닫기 ×</button></header><main><div id="msg" role="status"></div><div id="cards"></div><footer></footer></main></dialog>`;
    const q=s=>root.querySelector(s),dlg=q("dialog");
    let busy=false,active=true,needsLogin=!state.session?.officeToken;
    function clear(msg){q("#cards").replaceChildren();q("footer").replaceChildren();q("#msg").textContent=msg;q("#stamp").textContent=msg+" ›"}
    function add(parent,tag,str){const x=document.createElement(tag);x.textContent=str;parent.append(x);return x}
    async function refresh(){
      if(!active||busy||document.hidden)return;
      busy=true;
      try{
        const d=await window.officeCall("erp");
        if(!active)return;
        if(!d||!d.rows||d.rows.length!==8){clear("최신 자료 미확인");return}
        if(Date.now()/1000-d.ts>=2700){clear("갱신 지연 · "+d.stamp.slice(5,16));return}
        clear("조회 "+d.stamp.slice(5,16));
        q("#msg").textContent="SAP 조회 "+d.stamp+" · 30분 간격";
        ["MDF","제재목"].forEach((name,j)=>{
          const box=add(q("#cards"),"section","");add(box,"h3",name);
          for(const row of d.rows.slice(4*j,4*j+4)){
            const a=add(box,"article","");
            ["span","strong","small","i"].forEach((tag,i)=>add(a,tag,row[i]));
          }
        });
        d.notes.forEach(n=>add(q("footer"),"p",n));
      }catch(e){if(active){needsLogin=e.status===401;clear(needsLogin?"Google 다시 로그인":e.status===403?"열람 권한 없음":e.status===503?"자료 갱신 대기":"연결 재시도 중");}}
      finally{busy=false}
    }
    q("#open").onclick=()=>{if(needsLogin){clearSession();showLogin("일정·메모·메일과 SAP를 연결하려면 회장님 Google 계정으로 로그인하세요.");return}dlg.showModal();refresh()};
    q("#close").onclick=()=>dlg.close();
    function visible(){if(document.hidden)clear("조회 대기");else refresh()}
    document.addEventListener("visibilitychange",visible);
    const timer=setInterval(refresh,60000);refresh();
    return ()=>{active=false;clearInterval(timer);document.removeEventListener("visibilitychange",visible);dlg.close();host.remove()};
  }
  function mountWang(){
    const host=document.createElement('div');
    host.id='wang-center';
    host.style.cssText='margin-right:auto;flex:none';
    $('.topbar__brand').after(host);
    const root=host.attachShadow({mode:'closed'});
    root.innerHTML=`<style>
      *{box-sizing:border-box}button{font:700 14px system-ui;border:none;cursor:pointer;border-radius:10px;padding:10px 12px;background:#e3f4ef;color:#07534b}
      #open{background:#ffda77;color:#302402;min-height:40px}
      dialog{margin:auto;width:min(540px,95vw);max-height:88dvh;border:0;border-radius:18px;padding:0;color:#183146;background:#f5f8fa;font:15px/1.5 system-ui;overflow:auto}
      dialog::backdrop{background:#051220ad}
      header{position:sticky;top:0;padding:16px;background:#113742;color:white}
      div{display:flex;align-items:center;justify-content:space-between;gap:8px}
      small{display:block;color:#d7e9eb}main{padding:14px}
      form,.entry{padding:12px;border:1px solid #dce5ea;background:white;border-radius:12px;margin-top:10px}
      label,h3{font-size:15px;font-weight:700}h3{margin:18px 0 6px}
      textarea{display:block;width:100%;font:16px/1.4 system-ui;background:#f6f9fa;color:#183146;border:1px solid #c9d9da;border-radius:9px;margin:8px 0;padding:10px;resize:vertical}
      #send{background:#08645b;color:white;flex:none;min-height:44px}#send:disabled{opacity:.6}
      #result{font-size:12px;color:#405b64}aside{font-size:14px;overflow-wrap:anywhere}
      .entry{display:block;white-space:pre-wrap}.entry article{margin:6px 0 0}
      p{margin:6px 0;color:#546776;font-size:13px}
      details{background:white;border:1px solid #dce5ea;border-radius:12px;padding:12px;margin-top:10px;overflow-wrap:anywhere}
      summary{cursor:pointer}strong{display:block;color:#006556;font-size:13px;margin-bottom:4px}
      article{white-space:pre-wrap;margin-top:10px;border-top:1px solid #ddd;padding-top:10px}
    </style><button id="open" aria-haspopup="dialog">왕실장</button>
    <dialog aria-label="왕실장 업무현황"><header><div><b>왕실장 · 통합보고</b><button id="close">닫기 ×</button></div>
    <small>비서실 지시 현황과 왕실장 답변</small></header>
    <main><div><b>비서실 업무현황</b><button id="retry">새로고침</button></div>
    <p role="status"></p>
    <form><label for="command">왕실장에게 지시</label>
      <textarea id="command" maxlength="3000" rows="3" placeholder="확인할 업무나 지시를 입력하세요" required></textarea>
      <div><span id="result" role="status">민감정보 입력 금지</span><button id="send" type="submit">지시 보내기</button></div>
    </form>
    <h3>Claude Duet · 왕실장 보고함</h3>
    <small id="duetStatus" role="status">연결 확인 중</small><div id="duetRows" style="display:block"></div>
    <h3>왕실장 보고 및 지시 내역</h3><aside></aside>
    <h3>비서별 지시와 답변</h3><section></section></main></dialog>`;
    const q=s=>root.querySelector(s),dlg=q('dialog'),list=q('section');
    let timer,seq=0,active=true,busy=false,last=-1,draft=null;
    function paint(doc){
      if(!active||!dlg.open||doc.rev<last)return;
      last=doc.rev;
      const box=q('aside'),parts=document.createDocumentFragment();
      const names={queued:'접수 · 전달 대기',sending:'전달 확인 중',sent:'전달 완료 · 답변 대기',answered:'왕실장 답변',error:'전달 미확인',report:'왕실장 보고'};
      for(const x of doc.items.slice().reverse()){
        const card=el('div','entry'),stamp=new Date(x.ts*1000).toLocaleString('ko-KR',{timeZone:'Asia/Seoul'});
        card.append(el('strong','',(names[x.status]||'미확인')+' · '+stamp));
        if(x.text)card.append(el('span','',x.text));
        if(x.reply)card.append(el('article','',x.reply));
        parts.append(card)
      }
      box.replaceChildren(parts);
      if(!doc.items.length)box.textContent='아직 등록된 지시가 없습니다.';
    }
    async function connect(){
      const id=++seq;
      try{
        const doc=await window.officeCall('wang/desk');
        if(active&&seq===id)paint(doc)
      }catch(e){
        if(active&&seq===id&&dlg.open){
          q('aside').textContent=e.status===401||e.status===403||!state.session?.officeToken?'비서실 계정 인증이 필요합니다. 다시 로그인해 주세요.':'왕실장 내역 조회 실패 · 자동 재시도 중';
        }
      }
    }
    q('form').onsubmit=async e=>{
      e.preventDefault();
      const field=q('textarea'),text=field.value.trim();
      if(!text||busy)return;
      if(!draft||draft.text!==text)draft={id:crypto.randomUUID(),text};
      busy=true;field.readOnly=true;q('#send').disabled=true;
      q('#result').textContent='접수 확인 중…';
      try{
        const doc=await window.officeCall('wang/desk',draft);
        if(!doc.items.some(x=>x.id===draft.id&&x.text===text))throw Error();
        if(!active)return;
        ++seq;paint(doc);field.value='';draft=null;
        q('#result').textContent='접수 완료 · 아래에서 진행 상태를 확인하세요.';
      }catch(err){
        q('#result').textContent=err.status===401||err.status===403||!state.session?.officeToken?'인증 필요 · 다시 로그인하세요.':'접수 미확인 · 같은 내용으로 다시 시도하세요.';
      }finally{busy=false;field.readOnly=false;q('#send').disabled=false}
    };
    function draw(ok){
      if(!dlg.open)return;
      if(!ok){q('p').textContent='현황 조회 실패 · 새로고침해 주세요.';list.replaceChildren();return}
      const rows=state.instructItems.slice().reverse();
      const pending=rows.filter(x=>x.status==='pending').length;
      const answers=rows.filter(x=>x.status==='done'&&x.reply).length;
      q('p').textContent='답변 대기 '+pending+'건 · 최근 답변 '+answers+'건 · '+new Date(state.lastInstructAt).toLocaleTimeString('ko-KR')+' 조회';
      const opened=new Set([...list.querySelectorAll('details[open]')].map(e=>e.dataset.key));
      const frag=document.createDocumentFragment();
      for(const x of rows){
        const d=document.createElement('details'),s=document.createElement('summary');
        d.dataset.key=String(x.id);d.open=opened.has(d.dataset.key);
        const done=x.status==='done'&&x.reply;
        s.append(el('strong','',metaOf(x).short+' · '+(done?'답변 도착':x.status==='pending'?'대기':'미확인')+' · '+fmtTime(x.created_at)));
        const title=cleanTopic(x.message,false);
        s.append(document.createTextNode(title.length>80?title.slice(0,80)+'…':title));
        d.append(s,el('article','',title+(done?'\n\n'+x.reply:'')));frag.append(d)
      }
      list.replaceChildren(frag);
      if(!rows.length)list.textContent='조회된 지시가 없습니다.';
    }
    function refresh(){connect();q('p').textContent='현황 조회 중…';pollInstruct()}
    q('#open').onclick=()=>{dlg.showModal();refresh();clearInterval(timer);timer=setInterval(()=>{if(!document.hidden&&dlg.open)connect()},12000)};
    function compose(input,submit=false){
      const field=q('textarea');
      if(busy||state.sending)return;
      if(field.value||input.value.length>field.maxLength){
        q('#result').textContent=field.value?'왕실장에 작성 중인 글이 있어 전송하지 않았습니다. 하단 입력도 유지됩니다.':'3,000자 이내로 줄여 주세요. 하단 입력은 유지됩니다.';
        q('#open').click();return;
      }
      field.value=input.value;input.value='';autoGrow(input);
      q('#result').textContent='내용 확인 후 지시 보내기를 누르세요.';
      q('#open').click();
      if(submit)q('#send').click();
    }
    q('#close').onclick=()=>dlg.close();
    q('#retry').onclick=refresh;
    dlg.onclose=()=>{seq++;clearInterval(timer);last=-1;q('aside').replaceChildren();list.replaceChildren()};
    function resume(){if(dlg.open&&!document.hidden)refresh()}
    document.addEventListener('visibilitychange',resume);
    function duet(doc,note){
      if(!active)return;
      q('#duetStatus').textContent=note;
      if(!doc)return;
      const box=q('#duetRows');
      const key=JSON.stringify(doc.items.map(x=>[x.id,x.direct]));
      if(box.dataset.key===key)return;
      box.dataset.key=key;
      box.replaceChildren();
      for(const x of doc.items.slice().reverse()){
        const card=el('details','entry');
        const stamp=new Date(x.received).toLocaleString('ko-KR',{timeZone:'Asia/Seoul'});
        card.append(el('summary','',(x.test?'시험 보고':'참고 보고')+' · '+stamp+(x.direct?' · 직접 수신':' · 웹 수신')));
        card.append(el('article','',x.reply));box.append(card);
      }
    }
    return {dlg,draw,compose,duet,remove(){active=false;clearInterval(timer);document.removeEventListener('visibilitychange',resume);dlg.close();host.remove()}}
  }
  function startDuetBridge(panel) {
    const user=state.session, path='wang/duet', tag='[왕실장 보고]', test=tag+' 다솔하늘';
    let alive=true, busy=false, timer, failedSend=false;
    const current=()=>alive && user===state.session && !document.hidden;
    function render(doc,note) {
      if(current())panel.duet(doc,note);
    }
    async function tick(){
      if(!current()||busy)return;
      busy=true;
      try {
        if(!user?.officeToken||baseUrl()!=='https://wang.foresco.biz') {
          render(null,'두 서버에 다시 로그인해 주세요.');return;
        }
        let doc=await window.officeCall(path);
        if(!current())return;
        const lane='?source=claude-duet&agent=claude-duet';
        const replies=await api('/api/muse-chat/replies'+lane+'&limit=200');
        if(!current())return;
        const known=new Set(doc.known), rows=[];
        let unverified=false, seen=false;
        for(const r of replies.items){
          if(r.source!=='claude-duet'||r.agent!=='claude-duet'||r.meeting_id||
             r.domain_scope!=='general'||r.status!=='done')continue;
          if(r.topic===test)seen=true;
          if(known.has(r.id)||typeof r.reply!=='string'||
             !(r.topic?.startsWith(tag)||/^\s*(?:\[왕실장 보고\]|왕실장님?\s*(?:께|에게|,))/.test(r.reply)))continue;
          if(r.answered_via!=='agent-key'||(r.answered_by&&r.answered_by!=='claude-duet')||
             !/^it_[0-9a-f]{12,40}$/.test(r.id)||!r.reply.trim()||r.reply.length>16000||
             !Number.isFinite(Date.parse(r.replied_at))){unverified=true;continue}
          const {source,agent,status,answered_via,answered_by,domain_scope,reply,replied_at,id}=r;
          rows.push({source,agent,status,answered_via,answered_by,domain_scope,reply,replied_at,id,
                     topic:r.topic===test?test:r.topic?.startsWith(tag)?tag:''});
        }
        if(rows.length){
          for(let i=0;i<rows.length;i+=3){
            if(!current())return;
            await window.officeCall(path,{rows:rows.slice(i,i+3)});
          }
          if(!current())return;
          doc=await window.officeCall(path);
        }
        if(!current())return;
        if(!doc.test_reserved&&!seen&&!doc.items.some(x=>x.test)){
          const pending=await api('/api/muse-chat/pending'+lane);
          if(!current())return;
          if(!pending.items.some(r=>r.topic===test)){
            doc=await window.officeCall(path,{op:'reserve'});
            if(!current())return;
            if(doc.reserved){
              failedSend=true;
              const ack=await api('/api/muse-chat/send',{method:'POST',body:{
                target:'claude-duet',domain_scope:'general',topic:test,meeting_turns:1,
                message:'왕실장입니다. 앞으로 왕실장 앞으로 보내는 일반 참고 보고는 [왕실장 보고]로 시작해 주세요. Chief는 앤실장입니다. 회장님 지시로 수신 시험을 합니다. 이 답변에 [왕실장 보고] 다솔하늘 · 참고용 보고 · 결제 및 외부 발송 금지를 포함하고 본인 말로 수신 사실을 한 줄 적어 주세요. 실제 업무 자료는 제외하세요.'}});
              if(!ack.ok||ack.item?.agent!=='claude-duet')throw Error();
              failedSend=false;
            }
          }
        }
        render(doc,unverified?'발신 인증 또는 형식 미확인 건이 있습니다.':
          doc.items.some(x=>x.test)?'시험 보고 수신 확인':failedSend?'시험 요청 접수 미확인':'시험 보고 수신 대기');
      }catch(e){
        render(null,e.status===401||e.status===403?'회장님 계정으로 다시 로그인해 주세요.':'보고 동기화 미확인 · 자동 재시도 중');
      }finally{busy=false}
    }
    timer=setInterval(tick,15000);
    document.addEventListener('visibilitychange',tick);tick();
    return ()=>{alive=false;clearInterval(timer);document.removeEventListener('visibilitychange',tick)};
  }

  var wang, stopDuet;
  var unmountERP;
  function stopTimers() {
    if(stopDuet){stopDuet();stopDuet=null}
    if(wang){wang.remove();wang=null}
    if(unmountERP){unmountERP();unmountERP=null;}
    if (state.timers.instruct) clearInterval(state.timers.instruct);
    if (state.timers.room) clearInterval(state.timers.room);
    if (state.timers.usage) clearInterval(state.timers.usage);
    state.timers.instruct = null;
    state.timers.room = null;
    state.timers.usage = null;
  }

  function startTimers() {
    stopTimers();
    unmountERP=mountERP();
    wang=mountWang();
    if(wang)stopDuet=startDuetBridge(wang);
    state.timers.instruct = setInterval(function () {
      if ((state.tab === "instruct" || wang?.dlg.open) && !document.hidden) pollInstruct();
    }, POLL.instruct);
    state.timers.room = setInterval(function () {
      if (state.tab === "room" && !document.hidden) pollRoom();
    }, POLL.room);
    state.timers.usage = setInterval(function () {
      if (state.tab === "usage" && !document.hidden) pollUsage();
    }, POLL.usage);
  }

  /* ── 입력창 ───────────────────────────────────────────── */
  function autoGrow(node) {
    node.style.height = "auto";
    node.style.height = Math.min(node.scrollHeight, 132) + "px";
  }

  function bindTextarea(node, form) {
    node.addEventListener("input", function () { autoGrow(node); });
    node.addEventListener("keydown", function (event) {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        if(form.id==="instruct-form" && direct==="wang")return;
        event.preventDefault();
        if (form.requestSubmit) form.requestSubmit();
        else form.dispatchEvent(new Event("submit", { cancelable: true }));
      }
    });
  }

  /* ── 이벤트 연결 ──────────────────────────────────────── */
  function bind() {
    $("#logout").addEventListener("click", function () {
      clearSession();
      showLogin("로그아웃했어요.");
    });

    var tabs = document.querySelectorAll(".tabs__btn");
    for (var i = 0; i < tabs.length; i += 1) {
      tabs[i].addEventListener("click", function (event) {
        setTab(event.currentTarget.getAttribute("data-tab"));
      });
    }

    document.querySelectorAll("[data-target]").forEach(function (button) {
      button.addEventListener("click", function () {
        setTarget(button.getAttribute("data-target"));
      });
    });
    document.querySelectorAll("#mode-seg .seg__btn").forEach(function (button) {
      button.addEventListener("click", function () { setMode(button.getAttribute("data-mode")); });
    });
    document.querySelectorAll("#turn-pills .pill").forEach(function (button) {
      button.addEventListener("click", function () { setTurns(Number(button.getAttribute("data-turns"))); });
    });
    document.querySelectorAll("#meeting-picks [data-agent]").forEach(function (button) {
      button.addEventListener("click", function () {
        toggleParticipant(button.getAttribute("data-agent"));
      });
    });
    document.querySelectorAll("#meeting-presets [data-preset]").forEach(function (button) {
      button.addEventListener("click", function () {
        applyPreset(button.getAttribute("data-preset"));
      });
    });

    document.querySelectorAll('#target-picks [data-direct]').forEach(b=>b.addEventListener('click',()=>chooseDirect(b.dataset.direct)));
    addScope($("#instruct-form"));
    addScope($("#room-form"));
    $("#instruct-form").addEventListener("submit", sendInstruct);
    $("#room-form").addEventListener("submit", sendRoom);
    bindTextarea($("#instruct-input"), $("#instruct-form"));
    bindTextarea($("#room-input"), $("#room-form"));

    $("#room-clear").addEventListener("click", clearRoom);
    $("#room-restore").addEventListener("click", restoreRoom);

    document.querySelectorAll("#usage-period-seg .seg__btn").forEach(function (button) {
      button.addEventListener("click", function () {
        setUsagePeriod(button.getAttribute("data-period"));
      });
    });
    $("#usage-refresh").addEventListener("click", function () { pollUsage(); });

    document.querySelectorAll("#osil-pages [data-osil]").forEach(function (button) {
      button.addEventListener("click", function () { openOsil(button.getAttribute("data-osil")); });
    });
    $("#osil-refresh").addEventListener("click", function () { openOsil(osilPage); });
    window.addEventListener("message", onOsilMessage);

    document.addEventListener("visibilitychange", function () {
      if (document.hidden) return;
      if (state.tab === "instruct") pollInstruct();
      else if (state.tab === "room") pollRoom();
      else if (state.tab === "usage") pollUsage();
    });
  }

  /* ── 시작 ─────────────────────────────────────────────── */
  function init() {
    var savedTab = sessionStorage.getItem(KEY.tab);
    state.tab = (savedTab === "room" || savedTab === "usage" || savedTab === "osil") ? savedTab : "instruct";
    var savedPeriod = sessionStorage.getItem(KEY.usagePeriod);
    state.usagePeriod = USAGE_PERIODS.indexOf(savedPeriod) >= 0 ? savedPeriod : "daily";
    state.mode = sessionStorage.getItem(KEY.mode) === "meeting" ? "meeting" : "single";
    state.turns = Number(sessionStorage.getItem(KEY.turns)) || 4;
    state.target = sessionStorage.getItem(KEY.target) || "pickle";
    if(state.target==="foresco-chief")state.target="pickle";
    try {
      var saved = JSON.parse(sessionStorage.getItem(KEY.agents) || "null");
      if (Array.isArray(saved)) state.agents = normalizeAgents(saved);
    } catch (e) { /* ignore */ }
    if (state.agents.length < 2) state.agents = ["muse", "pickle"];

    loadHidden();
    bind();
    setTarget(state.target);
    setParticipants(state.agents);
    setMode(state.mode);
    setTurns(state.turns);
    setUsagePeriod(state.usagePeriod);
    updateComposerHint();

    state.session = readSession();
    if (state.session) enterApp();
    else showLogin("");
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
