/* AI 비서실 — 앱 로직 (5인 통합 비서실 · 피클 / 메타 뮤즈 / Claude Duet / ChatGPT Dot / Foresco Chief)
 *
 * · 구글 로그인(GSI) → 24시간 세션 토큰은 sessionStorage에만 저장
 * · 비서실 지시 : 25초 폴링, 화면에 보이면 자동 확인(ack), 받는 AI 선택(전체·뮤즈·피클·Duet·Dot·Chief)
 * · 에이전트 채팅방 : 28초 피드 동기화, 5인 말풍선·색 배지, 자동 회의 참가자·턴 선택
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
  };

  var POLL = { instruct: 25000, room: 28000 };

  /* 자동 회의 1턴 말풍선에서 "[자동 회의 1/4] 주제:" 접두를 떼어냅니다. */
  var MEETING_PREFIX = /^\s*\[자동 회의\s*\d+\s*\/\s*\d+\]\s*(?:주제\s*[:：])?\s*/;

  /* 다섯 비서 — 서버 item.agent 값이 열쇠입니다. */
  var AGENTS = ["muse", "pickle", "claude-duet", "dot", "foresco-chief"];
  var AGENT_META = {
    muse: { name: "메타 뮤즈", short: "뮤즈", avatar: "🎼", cls: "muse", bubble: "bubble--muse" },
    pickle: { name: "피클", short: "피클", avatar: "🥒", cls: "pickle", bubble: "bubble--pickle" },
    "claude-duet": { name: "Claude Duet", short: "Duet", avatar: "🎭", cls: "duet", bubble: "bubble--duet" },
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

  var TARGETS = ["all", "muse", "pickle", "claude-duet", "dot", "foresco-chief"];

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
    timers: { instruct: null, room: null },
    observer: null,
    lastRoomAt: null,
    lastInstructAt: null,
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
    if (target === "all") return { name: "전체 5명", short: "전체", avatar: "👥", cls: "all" };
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

  function onCredential(response) {
    if (!response || !response.credential) return;
    api("/api/auth/google", { method: "POST", body: { id_token: response.credential } })
      .then(function (data) {
        state.session = saveSession(data);
        enterApp();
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
    $("#login-view").hidden = true;
    $("#main-view").hidden = false;
    $("#who").textContent = (state.session && state.session.email) || "";
    setTab(state.tab || "instruct");
    setTarget(state.target);
    setParticipants(state.agents);
    setMode(state.mode);
    setTurns(state.turns);
    startTimers();
  }

  function setTab(tab) {
    state.tab = tab === "room" ? "room" : "instruct";
    try { sessionStorage.setItem(KEY.tab, state.tab); } catch (e) { /* ignore */ }
    var buttons = document.querySelectorAll(".tabs__btn");
    for (var i = 0; i < buttons.length; i += 1) {
      var active = buttons[i].getAttribute("data-tab") === state.tab;
      buttons[i].classList.toggle("is-active", active);
      buttons[i].setAttribute("aria-selected", active ? "true" : "false");
    }
    $("#panel-instruct").hidden = state.tab !== "instruct";
    $("#panel-room").hidden = state.tab !== "room";
    if (state.tab === "instruct") pollInstruct();
    else pollRoom();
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
    var meta = targetMeta(state.target);
    $("#instruct-input").placeholder = state.target === "all"
      ? "다섯 비서에게 함께 묻습니다 (각자 따로 답합니다)"
      : meta.name + "에게 한 번 묻습니다";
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

  /* 받침에 따라 '이/가'를 붙입니다 (피클이 / 뮤즈가 / Duet이). */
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
        input.placeholder = "다섯 비서에게 함께 물어보세요";
        hint.textContent = "1회 질문 · 다섯 비서가 각각 따로 답합니다";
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
    return Boolean(item.agent ? AGENT_META[item.agent] : SOURCE_AGENT[item.source]);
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
    }).catch(function (err) {
      if (err.kind === "auth" || err.kind === "setup") return;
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

  function sendInstruct(event) {
    event.preventDefault();
    if (state.sending) return;
    var input = $("#instruct-input");
    var text = input.value.trim();
    if (!text) return;
    state.sending = true;
    $("#instruct-send").disabled = true;
    api("/api/muse-chat/send", {
      method: "POST",
      body: { message: text, target: state.target, meeting_turns: 1 },
    }).then(function (data) {
      input.value = "";
      autoGrow(input);
      var count = (data && data.count) || 1;
      if (count > 1) toast(count + "명에게 보냈어요 · 각자 답합니다");
      return pollInstruct();
    }).catch(function (err) {
      toast(err.kind === "setup" ? "RELAY_URL이 설정되지 않았습니다" : (err.message || "보내지 못했어요"));
    }).then(function () {
      state.sending = false;
      $("#instruct-send").disabled = false;
    });
  }

  /* ── 에이전트 채팅방 ──────────────────────────────────── */
  function pollRoom() {
    return api("/api/agent-chat/feed?limit=100").then(function (data) {
      state.roomItems = (data && data.items) || [];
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
    var isMeeting = state.mode === "meeting";
    var turns = isMeeting ? state.turns : 1;
    var body = { message: text, meeting_turns: turns };
    if (isMeeting) {
      if (state.agents.length < 2) { toast("참가 AI를 두 명 이상 골라 주세요"); return; }
      body.participants = state.agents.slice();
    } else {
      body.target = state.target;
    }

    state.sending = true;
    $("#room-send").disabled = true;
    api("/api/muse-chat/send", { method: "POST", body: body })
      .then(function () {
        input.value = "";
        autoGrow(input);
        if (isMeeting) toast("자동 회의 " + turns + "턴 시작 · 참가 " + state.agents.length + "명");
        else if (state.target === "all") toast("다섯 비서에게 보냈어요");
        return pollRoom();
      }).catch(function (err) {
        toast(err.kind === "setup" ? "RELAY_URL이 설정되지 않았습니다" : (err.message || "보내지 못했어요"));
      }).then(function () {
        state.sending = false;
        $("#room-send").disabled = false;
      });
  }

  /* ── 타이머 ───────────────────────────────────────────── */
  function stopTimers() {
    if (state.timers.instruct) clearInterval(state.timers.instruct);
    if (state.timers.room) clearInterval(state.timers.room);
    state.timers.instruct = null;
    state.timers.room = null;
  }

  function startTimers() {
    stopTimers();
    state.timers.instruct = setInterval(function () {
      if (state.tab === "instruct" && !document.hidden) pollInstruct();
    }, POLL.instruct);
    state.timers.room = setInterval(function () {
      if (state.tab === "room" && !document.hidden) pollRoom();
    }, POLL.room);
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

    $("#instruct-form").addEventListener("submit", sendInstruct);
    $("#room-form").addEventListener("submit", sendRoom);
    bindTextarea($("#instruct-input"), $("#instruct-form"));
    bindTextarea($("#room-input"), $("#room-form"));

    $("#room-clear").addEventListener("click", clearRoom);
    $("#room-restore").addEventListener("click", restoreRoom);

    document.addEventListener("visibilitychange", function () {
      if (document.hidden) return;
      if (state.tab === "instruct") pollInstruct();
      else pollRoom();
    });
  }

  /* ── 시작 ─────────────────────────────────────────────── */
  function init() {
    state.tab = sessionStorage.getItem(KEY.tab) === "room" ? "room" : "instruct";
    state.mode = sessionStorage.getItem(KEY.mode) === "meeting" ? "meeting" : "single";
    state.turns = Number(sessionStorage.getItem(KEY.turns)) || 4;
    state.target = sessionStorage.getItem(KEY.target) || "pickle";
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
