/**
 * DentalSync — Firebase 跨裝置同步模組
 * 同名使用者 = 自動同步，last-write-wins
 * 相容新舊路徑：新版寫 users/{id}/，舊版寫 users/{id}/data/
 */
(function () {
  "use strict";

  var FIREBASE_CONFIG = {
    apiKey: "AIzaSyACFnTGWEuhUp0htnMWe8i7XbHiAWjgoAc",
    authDomain: "ezpass-dental.com", // v580: 登入頁走自己網域 (Cloudflare Worker 代理 /__/auth/*),iOS Safari 才不會擋,
    databaseURL:
      "https://dental-exam-sync-default-rtdb.asia-southeast1.firebasedatabase.app",
    projectId: "dental-exam-sync",
    storageBucket: "dental-exam-sync.firebasestorage.app",
    messagingSenderId: "136556858599",
    appId: "1:136556858599:web:de382cbbef5099d63e2642",
  };

  var SYNC_KEYS = [
    "wrongbook_state",
    "daily_log",
    "wrongbook_lastpos",
    "notebook",
    "notebook_pending",
    "gemini_api_key",
    "gemini_api_keys",
    "github_token",
    "github_repo",
    "examHistory",
    "exam_reviewed",
    "nb_theme",
    "nb_theme_sat",
    "nb_theme_opa",
    "nb_theme_gstr",
    "nb_toc_mono",
    "nb_bg_style",
    "nb_font_style",
    "opt_marks", // v429:選項劃線/螢光筆痕跡(跨裝置同步)
  ];
  // v373:gemini_model 拿掉不跨 device sync
  // 原因:HUA 改 lite 馬上被別台 device IDB 內的 3.5 push 蓋回來，改設定改不掉
  // 改成本機獨立，每台 device 自己選 model
  // notebook chapter race:章節數會在多台 device IDB 之間飄，因為 sync 是 last-write-wins 沒章節級 merge

  var _db = null;
  var _userId = null;
  var _listeners = [];
  var _initialized = false;
  var _syncing = false;

  function isConfigured() {
    return (
      FIREBASE_CONFIG.apiKey !== "YOUR_API_KEY" && !!FIREBASE_CONFIG.databaseURL
    );
  }

  // ── 一棵樹:同一個帳號,每一科各自的學習資料 ─────────────────
  //  樹幹 (共用,不加科目):帳號、訂閱、口訣分享區、獎勵、風格、裝置
  //  樹枝 (每科各自):作答紀錄、錯題本、筆記本 ← 就是這裡
  //
  //  牙醫站是第一個站,它的資料一直放在 users/<帳號> 底下,
  //  為了不動到現有付費使用者的資料,**牙醫維持原路徑** (dataPath 空白),
  //  之後加入的科目才放到 users/<帳號>/x/<科目> 底下。
  function _subPath() {
    var p = (window.SITE && window.SITE.dataPath) || "";
    return p ? "/" + p : "";
  }
  // 後台索引的「這一科做題數」:daily_log 的日期鍵是 toISOString 的 UTC 日期,今天也用同一種算
  function _writeIndexDaily(payload, ts) {
    try {
      var o = typeof payload === "string" ? JSON.parse(payload) : payload || {};
      var tk = new Date().toISOString().slice(0, 10);
      var done = 0;
      var today = 0;
      Object.keys(o || {}).forEach(function (k) {
        var v = o[k];
        var n =
          typeof v === "number"
            ? v
            : Number((v && (v.count != null ? v.count : v.done)) || 0) || 0;
        done += n;
        if (k === tk) today = n;
      });
      var site =
        (window.SITE && window.SITE.dataPath && window.SITE.id) || "dental";
      _db
        .ref("users/__admin_index/" + _userId + "/x/" + site)
        .update({ ts: ts, done: done, today: today, td: tk })
        .catch(function () {});
    } catch (e) {}
  }
  function userRef() {
    return _db.ref("users/" + _userId + _subPath());
  }
  function userDataRef() {
    return _db.ref("users/" + _userId + _subPath() + "/data");
  }

  function isSyncKey(key) {
    if (!_userId) return false;
    return SYNC_KEYS.some(function (sk) {
      return key === _userId + "_" + sk;
    });
  }

  // ══════════════════════════════════════════
  // v371: stale-device 防呆 — 如果本地章節數遠少於歷史見過的最多，拒絕 push
  // 起因:HUA 某台 device IDB 只剩 108 章卻 _ts 比 remote 大,startup 時 push 蓋掉 remote 200 章
  function _countNotebookChapters(nbStr) {
    if (!nbStr || typeof nbStr !== "string") return -1;
    try {
      var obj = JSON.parse(nbStr);
      if (typeof obj === "string") obj = JSON.parse(obj); // 處理雙層 stringify
      if (obj && Array.isArray(obj.chapters)) return obj.chapters.length;
      return -1;
    } catch (e) {
      return -1;
    }
  }
  function _recordNbMax(nbStr) {
    if (!_userId) return;
    var n = _countNotebookChapters(nbStr);
    if (n < 0) return;
    try {
      var key = _userId + "__nb_max_chapters";
      var seen = parseInt(localStorage.getItem(key) || "0", 10);
      if (n > seen) localStorage.setItem(key, String(n));
    } catch (e) {}
  }
  // v374:push notebook 前先跟雲端做 chapter-level union merge,杜絕「device 互相覆蓋章節」
  // 邏輯:
  //   - 把雲端 chapters 跟本機 chapters 用 chapter.id 合併
  //   - 兩邊都有 → 取 updatedAt 較新的
  //   - 雲端有本機沒 → 保留(別台加的章節不會被本機覆蓋掉)
  //   - 本機有雲端沒 → 加入(本機加的)
  //   - history 簡單以本機為主(history merge 太複雜暫不做)
  function _parseNbStr(s) {
    if (!s) return null;
    var v = s;
    if (typeof v === "string") {
      try {
        v = JSON.parse(v);
      } catch (e) {
        return null;
      }
    }
    if (typeof v === "string") {
      try {
        v = JSON.parse(v);
      } catch (e) {
        return null;
      }
    }
    if (typeof v !== "object" || v === null) return null;
    return v;
  }
  function _mergeNotebookForPush(localNbStr) {
    if (!localNbStr || typeof localNbStr !== "string")
      return Promise.resolve(localNbStr);
    // v667: 先看雲端的 _ts (幾個位元組)。本機已經是最新 → 不用把整本筆記抓下來比對,
    //   直接推本機這一份就好。(以前每存一次筆記就下載一次整本,免費流量就是這樣燒掉的)
    return userRef()
      .child("_ts")
      .once("value")
      .then(function (tsSnap) {
        var remoteTs = tsSnap.val() || 0;
        var localTs =
          parseInt(localStorage.getItem(_userId + "__ts") || "0") || 0;
        if (remoteTs && localTs && remoteTs <= localTs) {
          return null; // 不用合併
        }
        return userDataRef().child("notebook").once("value");
      })
      .then(function (snap) {
        if (snap === null) return localNbStr;
        var remoteVal = snap.val();
        if (!remoteVal) return localNbStr;
        var local = _parseNbStr(localNbStr);
        var remote = _parseNbStr(remoteVal);
        if (!local || !Array.isArray(local.chapters)) return localNbStr;
        if (!remote || !Array.isArray(remote.chapters)) return localNbStr;
        var byId = {};
        remote.chapters.forEach(function (c) {
          if (c && c.id) byId[c.id] = c;
        });
        var localOnly = 0,
          localNewer = 0,
          sameOrOlder = 0;
        local.chapters.forEach(function (lc) {
          if (!lc || !lc.id) return;
          var rc = byId[lc.id];
          if (!rc) {
            byId[lc.id] = lc;
            localOnly++;
            return;
          }
          var lu = lc.updatedAt || 0;
          var ru = rc.updatedAt || 0;
          if (lu >= ru) {
            byId[lc.id] = lc;
            if (lu > ru) localNewer++;
            else sameOrOlder++;
          }
        });
        var ids = Object.keys(byId);
        // 保持 local order 為主 (local 章節順序對使用者有意義), 雲端獨有的接在後面
        var localIdSet = {};
        local.chapters.forEach(function (c) {
          if (c && c.id) localIdSet[c.id] = 1;
        });
        var merged = [];
        local.chapters.forEach(function (c) {
          if (c && c.id && byId[c.id]) {
            merged.push(byId[c.id]);
            delete byId[c.id];
          }
        });
        // 剩下的(雲端獨有)
        Object.keys(byId).forEach(function (id) {
          merged.push(byId[id]);
        });
        var mergedNb = {
          chapters: merged,
          history: local.history || remote.history || [],
        };
        if (local.byId) mergedNb.byId = local.byId;
        else if (remote.byId) mergedNb.byId = remote.byId;
        console.log(
          "[Sync] 🔀 v374 push-merge: local=" +
            local.chapters.length +
            " / remote=" +
            remote.chapters.length +
            " / merged=" +
            merged.length +
            "  (+" +
            localOnly +
            " 本機獨有, " +
            localNewer +
            " 本機較新, " +
            sameOrOlder +
            " 同步)",
        );
        return JSON.stringify(mergedNb);
      })
      .catch(function (e) {
        console.warn(
          "[Sync] mergeNotebookForPush failed, push as-is",
          e && e.message,
        );
        return localNbStr;
      });
  }
  function _safetyAllowNotebookPush(payloadNotebook) {
    if (!_userId) return true;
    var localCount = _countNotebookChapters(payloadNotebook);
    if (localCount < 0) return true; // 解不開，放行
    var seen = 0;
    try {
      seen = parseInt(
        localStorage.getItem(_userId + "__nb_max_chapters") || "0",
        10,
      );
    } catch (e) {}
    if (seen <= 0) return true;
    // 章節數明顯掉超過 30% → 視為 stale device 誤判，擋住 push
    // (HUA 案例:108/200=54% 還是擋掉; 真的要刪一堆章節請用「強制推送」forcePushToCloud 略過此檢查)
    if (localCount < seen * 0.7) {
      console.error(
        "[Sync] 🛡 BLOCKED push: local notebook only has " +
          localCount +
          " chapters but historical max was " +
          seen +
          " — refusing to overwrite remote (stale-device guard)",
      );
      try {
        // 留一個 marker,方便 debug
        localStorage.setItem(
          _userId + "__nb_push_blocked_at",
          String(Date.now()),
        );
        localStorage.setItem(
          _userId + "__nb_push_blocked_info",
          "local=" + localCount + " max=" + seen,
        );
      } catch (e) {}
      return false;
    }
    return true;
  }
  // ══════════════════════════════════════════

  /** Push to BOTH new path and old data/ path for backward compat */
  /** v283: notebook 改從 IDB 讀(localStorage 撞 quota 後 stale)
   *  v285: examHistory 也改從 IDB 讀(同樣理由，避免跨裝置同步遺失試卷紀錄) */
  // v601: 推雲端前確認「現在登入的人」= 這個模組初始化時的人;不一致 (同瀏覽器換帳號、舊分頁) 就不推
  function identityMismatch(where) {
    try {
      if (_userId && localStorage.getItem(_userId + "__wipe_pending")) {
        console.warn("[Sync] 清除中,略過 " + where);
        return true;
      }
      var nowId = localStorage.getItem("dental_cur_user");
      if (nowId && _userId && nowId !== _userId) {
        console.warn(
          "[Sync] 身份不一致,略過 " + where + ":",
          _userId,
          "→",
          nowId,
        );
        return true;
      }
    } catch (e) {}
    return false;
  }
  // v667: 推完之後把本機的「已同步到哪個時間」對齊雲端寫進去的值。
  //   沒對齊的話,下次開網頁會誤判「雲端比較新」→ 把整包資料重新下載一次。
  //   全新裝置 (還沒同步過,cur = 0) 不標記,免得永遠拉不到雲端既有的資料。
  // ═══ v692:每個項目各自記時間戳 ═══
  //   v691 已經改成「只抓 SYNC_KEYS」,但還是「只要雲端比較新就把 19 個 key 全抓」。
  //   實際上使用者一次通常只改一樣東西 —— 答一題只有錯題本變,筆記和考試紀錄沒變,
  //   卻要跟著下載 1.6 MB。
  //   所以推上去的時候,順便在 _kts/<key> 記下「這個 key 是什麼時候改的」;
  //   對面裝置先讀 _kts (19 個數字,幾百個位元組),比對之後**只抓真的變過的那幾個**。
  //
  //   相容性三道保險 (缺一不可,不然會漏資料):
  //     a. 雲端沒有 _kts (老帳號)            → 全抓
  //     b. 這台裝置沒有本機時間戳 (第一次同步) → 全抓
  //     c. 雲端 _ts 比較新、卻挑不出任何變動的 key
  //        (例如還在用舊版快取的裝置寫的,它只更新 _ts 不更新 _kts) → 全抓
  function _localKts() {
    try {
      var v = JSON.parse(localStorage.getItem(_userId + "__kts") || "{}");
      return v && typeof v === "object" ? v : {};
    } catch (e) {
      return {};
    }
  }
  function _bumpLocalKts(keys, ts) {
    if (!_userId || !ts || !keys || !keys.length) return;
    try {
      var m = _localKts();
      keys.forEach(function (sk) {
        m[sk] = ts;
      });
      localStorage.setItem(_userId + "__kts", JSON.stringify(m));
    } catch (e) {}
  }
  /** 推上去之前:把這次推的每個 key 各自蓋一個時間戳 */
  function _stampKts(payload) {
    if (!payload || !payload._ts) return payload;
    var ks = [];
    Object.keys(payload).forEach(function (k) {
      if (k.indexOf("_") === 0 || k.indexOf("/") >= 0) return;
      if (SYNC_KEYS.indexOf(k) < 0) return;
      payload["_kts/" + k] = payload._ts;
      ks.push(k);
    });
    _bumpLocalKts(ks, payload._ts);
    return payload;
  }
  /** 拉回來之後:把本機的每個 key 時間戳對齊雲端 */
  function _adoptKts(remote) {
    if (!remote || !_userId) return;
    var rk = remote._kts || {};
    var base = remote._ts || Date.now();
    var m = _localKts();
    SYNC_KEYS.forEach(function (sk) {
      if (remote[sk] === undefined || remote[sk] === null) return;
      m[sk] = rk[sk] || base;
    });
    // v718:這次問過、但雲端根本沒有的項目 (沒設過的偏好、空的考試紀錄…) 記成 0。
    //   以前不記 → 每次別台推任何東西,這台都把十幾個不存在的項目 (加舊路徑) 再問一遍。
    //   之後雲端有人寫了它,_kts 會大於 0,照樣抓得到。
    (remote._asked || []).forEach(function (sk) {
      if (SYNC_KEYS.indexOf(sk) >= 0 && !(sk in m)) m[sk] = 0;
    });
    try {
      localStorage.setItem(_userId + "__kts", JSON.stringify(m));
    } catch (e) {}
  }

  function _stampLocalTs(ts) {
    try {
      if (!ts || !_userId) return;
      var cur = parseInt(localStorage.getItem(_userId + "__ts") || "0") || 0;
      if (cur > 0 && ts > cur)
        localStorage.setItem(_userId + "__ts", String(ts));
    } catch (e) {}
  }
  // ═══ v718:做題進度 (wrongbook_state) 兩台裝置不互蓋 ═══
  //   使用者回報 (2026-11-26):「手機和平板之間已完成的題目進度沒有同步」。
  //   做題進度是「整包」推上去的:只要這台在還沒拿到別台最新進度的時候推了一次,
  //   別台的進度就從雲端消失 (別台自己還留著,要等它下次開站才補得回來)。
  //   三道保險:
  //     a. 推之前先看雲端的 _kts/wrongbook_state (一個數字);別台改過 → 抓下來逐題合併再推。
  //     b. 拉回來的做題進度一律逐題合併 (每題比 updatedAt),不再因為「本機時間比較新」整包丟掉。
  //     c. 雲端變了、但這台時間比較新所以不拉整包時,至少把做題進度對一次。
  //   順便修兩個流量問題 (同一支測試量出來的):
  //     d. pushOne 也蓋 _kts —— 以前沒蓋,對面每次都判成「不知道是誰變了」→ 19 個項目全抓 (含整本筆記)。
  //     e. 本機的做題進度跟雲端一模一樣時不要再推 —— 以前兩台都開著會互相對推停不下來。
  //   回歸測試:07_共用版/tests/check_two_device_sync.js (兩個瀏覽器身分 + 假雲端)
  var _ownTs = {}; // 這台「自己寫上去的」或「已經拉回來對過的」雲端 _ts → 監聽收到別的值 = 別台剛推了東西
  var _ownTsList = [];
  function _noteOwnTs(ts) {
    if (!ts || _ownTs[ts]) return;
    _ownTs[ts] = 1;
    _ownTsList.push(ts);
    if (_ownTsList.length > 80) delete _ownTs[_ownTsList.shift()];
  }
  var _cloudWbStr = null; // 這台所知「雲端現在的做題進度」(剛拉回來的、或剛推成功的)
  var _cloudWbCanon = null;
  function _noteCloudWb(str) {
    if (typeof str !== "string") return;
    _cloudWbStr = str;
    _cloudWbCanon = null;
  }
  function _wbParse(s) {
    var v = s;
    for (var i = 0; i < 2 && typeof v === "string"; i++) {
      try {
        v = JSON.parse(v);
      } catch (e) {
        return null;
      }
    }
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  }
  // 內容一樣、只是題目順序不同也要算「一樣」(每台合併出來的順序不同)
  function _wbCanon(str) {
    var o = _wbParse(str);
    if (!o) return null;
    try {
      return JSON.stringify(
        Object.keys(o)
          .sort()
          .map(function (qid) {
            var s = o[qid] || {};
            return [
              qid,
              Object.keys(s)
                .sort()
                .map(function (k) {
                  return [k, s[k]];
                }),
            ];
          }),
      );
    } catch (e) {
      return null;
    }
  }
  function _wbSameAsCloud(str) {
    if (_cloudWbStr === null || typeof str !== "string") return false;
    if (str === _cloudWbStr) return true;
    if (str.length !== _cloudWbStr.length) return false; // 內容一樣 → 長度一定一樣
    if (_cloudWbCanon === null) _cloudWbCanon = _wbCanon(_cloudWbStr) || "";
    var c = _wbCanon(str);
    return !!c && c === _cloudWbCanon;
  }
  // (e) 通用版:每個項目記一個「雲端現在那一份」的指紋 (長度 + 雜湊)。
  //   本機要推的內容跟它一模一樣 → 不用推。
  //   筆記本 / 考試紀錄從雲端拉回來時,練習本會把「合併後」的結果寫回本機,那一下以前會被當成
  //   「本機改了」→ 整本筆記又推回雲端 → 對面再拉、再推…… (實測:手機光做題,平板就把整本筆記重抓)
  var _cloudSig = {};
  function _sig(str) {
    if (typeof str !== "string") return "";
    var h = 2166136261;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return str.length + ":" + h;
  }
  function _noteCloud(sk, str) {
    if (typeof str !== "string") return;
    _cloudSig[sk] = _sig(str);
    if (sk === "wrongbook_state") _noteCloudWb(str);
  }
  function _noteCloudAll(obj) {
    if (!obj) return;
    SYNC_KEYS.forEach(function (sk) {
      if (typeof obj[sk] === "string") _noteCloud(sk, obj[sk]);
    });
  }
  function _sameAsCloud(sk, str) {
    if (typeof str !== "string") return false;
    if (sk === "wrongbook_state") return _wbSameAsCloud(str);
    return !!_cloudSig[sk] && _cloudSig[sk] === _sig(str);
  }
  function _wbWithCount(s, cnt) {
    var o = {};
    Object.keys(s).forEach(function (k) {
      o[k] = s[k];
    });
    o.count = cnt;
    return o;
  }
  /** 逐題合併 (規則跟練習本的 applyRemoteWrongbook 一樣)。fromRemote = 從雲端那份補進來幾題 */
  function _mergeWb(local, remote) {
    var merged = {};
    var fromRemote = 0;
    Object.keys(local).forEach(function (qid) {
      merged[qid] = local[qid];
    });
    Object.keys(remote).forEach(function (qid) {
      var r = remote[qid] || {};
      var m = merged[qid];
      if (!m) {
        merged[qid] = r;
        fromRemote++;
        return;
      }
      var mTs = m.updatedAt || 0;
      var rTs = r.updatedAt || 0;
      var cnt = Math.max(m.count || 0, r.count || 0);
      if (mTs > 0 && rTs > 0) {
        if (rTs > mTs) {
          merged[qid] = _wbWithCount(r, cnt);
          fromRemote++;
        } else if (cnt !== (m.count || 0)) {
          merged[qid] = _wbWithCount(m, cnt);
          fromRemote++;
        }
        return;
      }
      if (mTs > 0 && rTs === 0) return;
      if (rTs > 0 && mTs === 0) {
        merged[qid] = r;
        fromRemote++;
        return;
      }
      var mHas = m.status && m.status !== "none";
      var rHas = r.status && r.status !== "none";
      if (!mHas && rHas) {
        merged[qid] = r;
        fromRemote++;
        return;
      }
      if (mHas && !rHas) return;
      var both = _wbWithCount(m, cnt);
      Object.keys(r).forEach(function (k) {
        if (k !== "count") both[k] = r[k];
      });
      if (JSON.stringify(both) !== JSON.stringify(m)) fromRemote++;
      merged[qid] = both;
    });
    return { merged: merged, fromRemote: fromRemote };
  }
  /** 把別台的做題進度補到這台 (畫面 + 本機存檔)。練習本頁有 bridge 就交給它 (會順便寫 IDB、更新畫面) */
  function _applyRemoteWb(remoteStr) {
    try {
      if (
        window._wrongbookIdbBridge &&
        window._wrongbookIdbBridge.applyRemoteWrongbook
      ) {
        window._wrongbookIdbBridge.applyRemoteWrongbook(remoteStr);
        return;
      }
      // 沒有練習本的頁面 (首頁…):跟本機那份逐題合併後寫回
      var cur = localStorage.getItem(_userId + "_wrongbook_state");
      var m = _mergeWb(_wbParse(cur) || {}, _wbParse(remoteStr) || {});
      var was = _syncing;
      _syncing = true;
      try {
        localStorage.setItem(
          _userId + "_wrongbook_state",
          JSON.stringify(m.merged),
        );
      } catch (e) {}
      _syncing = was;
    } catch (e) {}
  }
  /**
   * (a) 推做題進度之前:別台有沒有改過?有 → 抓下來逐題合併,回傳合併後的字串;沒有 → 原樣回傳。
   *   平常只多讀一個數字 (_kts/wrongbook_state);只有別台真的改過才下載它那份。
   */
  function _reconcileWb(localStr) {
    if (!_db || !_userId || typeof localStr !== "string")
      return Promise.resolve(localStr);
    return userRef()
      .child("_kts")
      .child("wrongbook_state")
      .once("value")
      .then(function (ks) {
        var rk = Number(ks.val()) || 0;
        var lk = _localKts();
        var mine = Number(lk.wrongbook_state) || 0;
        // 雲端沒記這個項目的時間戳 → 只有「這台也從來沒對過」才需要抓 (全新裝置 / 老帳號)
        if (rk ? rk <= mine : "wrongbook_state" in lk) return null;
        return userRef()
          .child("wrongbook_state")
          .once("value")
          .then(function (snap) {
            return { rk: rk, val: snap.val() };
          });
      })
      .then(function (res) {
        if (!res) return localStr;
        if (res.rk) _bumpLocalKts(["wrongbook_state"], res.rk); // 這一版已經對過了
        var remoteStr = res.val;
        if (!remoteStr || typeof remoteStr !== "string") return localStr;
        _noteCloudWb(remoteStr);
        var remote = _wbParse(remoteStr);
        if (!remote) return localStr;
        var m = _mergeWb(_wbParse(localStr) || {}, remote);
        if (!m.fromRemote) return localStr; // 別台沒有這台不知道的東西
        console.log(
          "[Sync] 🔀 做題進度:雲端有別台的新進度 " +
            m.fromRemote +
            " 題,合併後再推",
        );
        _applyRemoteWb(remoteStr);
        return JSON.stringify(m.merged);
      })
      .catch(function (e) {
        console.warn("[Sync] 做題進度合併失敗,照原樣推", e && e.message);
        return localStr;
      });
  }

  function pushToFirebase(force) {
    if (!_db || !_userId) return Promise.resolve();
    if (identityMismatch("pushAll")) return Promise.resolve();
    var payload = { _ts: Date.now() };
    _noteOwnTs(payload._ts);
    var oldPayload = {};
    var IDB_KEYS = ["notebook", "examHistory", "wrongbook_state"];
    // 先把可以從 localStorage 拿的都拿了
    SYNC_KEYS.forEach(function (sk) {
      if (IDB_KEYS.indexOf(sk) >= 0) return; // 這些走 IDB,稍後處理
      var val = localStorage.getItem(_userId + "_" + sk);
      if (val !== null) {
        payload[sk] = val;
        oldPayload[sk] = val;
      }
    });
    // notebook 從 IDB 拿
    var notebookPromise = (function () {
      if (
        window._notebookIdbBridge &&
        window._notebookIdbBridge.getNotebookPayload
      ) {
        return window._notebookIdbBridge
          .getNotebookPayload()
          .then(function (idbVal) {
            if (idbVal) {
              payload.notebook = idbVal;
              oldPayload.notebook = idbVal;
            } else {
              var lsVal = localStorage.getItem(_userId + "_notebook");
              if (lsVal !== null) {
                payload.notebook = lsVal;
                oldPayload.notebook = lsVal;
              }
            }
          })
          .catch(function () {
            var lsVal = localStorage.getItem(_userId + "_notebook");
            if (lsVal !== null) {
              payload.notebook = lsVal;
              oldPayload.notebook = lsVal;
            }
          });
      }
      var lsVal = localStorage.getItem(_userId + "_notebook");
      if (lsVal !== null) {
        payload.notebook = lsVal;
        oldPayload.notebook = lsVal;
      }
      return Promise.resolve();
    })();
    // examHistory 從 IDB 拿(v285)
    var examHistPromise = (function () {
      if (
        window._examHistoryIdbBridge &&
        window._examHistoryIdbBridge.getExamHistoryPayload
      ) {
        return window._examHistoryIdbBridge
          .getExamHistoryPayload()
          .then(function (idbVal) {
            if (idbVal) {
              payload.examHistory = idbVal;
              oldPayload.examHistory = idbVal;
            } else {
              var lsVal = localStorage.getItem(_userId + "_examHistory");
              if (lsVal !== null) {
                payload.examHistory = lsVal;
                oldPayload.examHistory = lsVal;
              }
            }
          })
          .catch(function () {
            var lsVal = localStorage.getItem(_userId + "_examHistory");
            if (lsVal !== null) {
              payload.examHistory = lsVal;
              oldPayload.examHistory = lsVal;
            }
          });
      }
      var lsVal = localStorage.getItem(_userId + "_examHistory");
      if (lsVal !== null) {
        payload.examHistory = lsVal;
        oldPayload.examHistory = lsVal;
      }
      return Promise.resolve();
    })();
    // wrongbook_state 從 IDB 拿(v286)
    var wrongbookPromise = (function () {
      if (
        window._wrongbookIdbBridge &&
        window._wrongbookIdbBridge.getWrongbookPayload
      ) {
        return window._wrongbookIdbBridge
          .getWrongbookPayload()
          .then(function (idbVal) {
            if (idbVal) {
              payload.wrongbook_state = idbVal;
              oldPayload.wrongbook_state = idbVal;
            } else {
              var lsVal = localStorage.getItem(_userId + "_wrongbook_state");
              if (lsVal !== null) {
                payload.wrongbook_state = lsVal;
                oldPayload.wrongbook_state = lsVal;
              }
            }
          })
          .catch(function () {
            var lsVal = localStorage.getItem(_userId + "_wrongbook_state");
            if (lsVal !== null) {
              payload.wrongbook_state = lsVal;
              oldPayload.wrongbook_state = lsVal;
            }
          });
      }
      var lsVal = localStorage.getItem(_userId + "_wrongbook_state");
      if (lsVal !== null) {
        payload.wrongbook_state = lsVal;
        oldPayload.wrongbook_state = lsVal;
      }
      return Promise.resolve();
    })();
    _syncing = true;
    return Promise.all([notebookPromise, examHistPromise, wrongbookPromise])
      .then(function () {
        // v718(a):做題進度推之前先跟雲端對一次 (「強制推送」是使用者明說要蓋掉,不對)
        if (force || typeof payload.wrongbook_state !== "string") return;
        return _reconcileWb(payload.wrongbook_state).then(function (wb) {
          payload.wrongbook_state = wb;
          oldPayload.wrongbook_state = wb;
        });
      })
      .then(function () {
        // v371: stale-device guard — 章節數暴跌就拒絕 push (force=true 略過，給「強制推送」用)
        if (
          !force &&
          payload.notebook !== undefined &&
          !_safetyAllowNotebookPush(payload.notebook)
        ) {
          delete payload.notebook;
          delete oldPayload.notebook;
          _stampLocalTs(payload._ts); // 送出前就記,頁面被關掉也不會漏
          return Promise.all([
            userRef().update(_stampKts(payload)),
            userDataRef().update(oldPayload),
          ]);
        }
        // v374: notebook 走 chapter-level union merge 後再 push, 避免 device 互相覆蓋章節
        if (payload.notebook !== undefined) {
          return _mergeNotebookForPush(payload.notebook).then(
            function (merged) {
              payload.notebook = merged;
              oldPayload.notebook = merged;
              _recordNbMax(merged); // 更新本機歷史最大值
              _stampLocalTs(payload._ts);
              return Promise.all([
                userRef().update(_stampKts(payload)),
                userDataRef().update(oldPayload),
              ]);
            },
          );
        }
        _stampLocalTs(payload._ts);
        return Promise.all([
          userRef().update(_stampKts(payload)),
          userDataRef().update(oldPayload),
        ]);
      })
      .then(function () {
        // v718(e):推成功 → 記住雲端現在就是這幾份
        _noteCloudAll(payload);
      })
      .catch(function (err) {
        console.error("[Sync] push error:", err);
      })
      .finally(function () {
        _syncing = false;
      });
  }

  /**
   * v691:只抓「真的會用到」的那幾個 key,不要把整包 users/<uid> 抓下來。
   *
   * 2026-09-12 的帳單爆掉就是這裡:一個帳號在 users/<uid> 底下長這樣 ——
   *   notebook_backups 4.76 MB  ← 抓下來**完全沒用到**,直接丟掉
   *   data             2.02 MB  ← 舊路徑的重複副本,也幾乎沒用到
   *   notebook         1.04 MB  ← 只有這些才是真的要的
   *   examHistory      0.59 MB
   *   其他             0.44 MB
   * 整包 8.85 MB,其中 6.8 MB (77%) 是白抓的。而「雲端比較新就整包抓」一天會被
   * 觸發幾十次 (兩台裝置同時開著,答一題就觸發一次) → 一天白白下載好幾百 MB。
   *
   * 改成一個 key 一個 key 拿。Firebase 的 SDK 走同一條 websocket,20 個小請求
   * 不會比 1 個大請求慢,但下載量從 8.85 MB 掉到約 2 MB。
   *
   * 舊路徑 data/ 的相容不能拿掉 —— 還沒搬家的老帳號 (例如 shirley) 全靠它。
   * 但只補「根目錄真的沒有」的那幾個 key,一樣一個一個拿,不整包抓。
   */
  function _readKeys(only) {
    var want = only || SYNC_KEYS;
    var jobs = [
      userRef().child("_ts").once("value"),
      userRef().child("_meta").once("value"),
    ];
    want.forEach(function (sk) {
      jobs.push(userRef().child(sk).once("value"));
    });
    return Promise.all(jobs).then(function (snaps) {
      var result = {};
      result._asked = want.slice(); // v718:問過但雲端沒有的項目也要記,不然每次都重問 (見 _adoptKts)
      result._ts = snaps[0].val() || 0;
      result._meta = snaps[1].val() || null; // v602: 讓 syncOnLoad 看得到 wipe_ts
      var missing = [];
      want.forEach(function (sk, i) {
        var v = snaps[i + 2].val();
        if (v !== undefined && v !== null) result[sk] = v;
        else missing.push(sk);
      });
      if (!missing.length) return result;
      return Promise.all(
        missing.map(function (sk) {
          return userRef().child("data").child(sk).once("value");
        }),
      ).then(function (ds) {
        missing.forEach(function (sk, i) {
          var v = ds[i].val();
          if (v !== undefined && v !== null) result[sk] = v;
        });
        return result;
      });
    });
  }

  /** v692:先看 _kts,只抓真的變過的那幾個 key (相容性保險見上面說明) */
  function _readChanged() {
    return Promise.all([
      userRef().child("_ts").once("value"),
      userRef().child("_kts").once("value"),
    ]).then(function (r) {
      var remoteTs = r[0].val() || 0;
      var remoteKts = r[1].val();
      var localTs =
        parseInt(localStorage.getItem(_userId + "__ts") || "0") || 0;
      var local = _localKts();
      // (a) 老帳號沒有 _kts  (b) 這台第一次同步 → 兩種都全抓
      if (
        !remoteKts ||
        typeof remoteKts !== "object" ||
        !Object.keys(local).length
      )
        return _readKeys().then(function (res) {
          res._kts =
            remoteKts && typeof remoteKts === "object" ? remoteKts : null;
          return res;
        });
      var changed = SYNC_KEYS.filter(function (sk) {
        var rk = remoteKts[sk] || 0;
        // 雲端沒記這個 key 的時間戳 → 只有「本機也從來沒拉過」才需要抓
        return rk ? rk > (local[sk] || 0) : !(sk in local);
      });
      // (c) 最重要的一道:_ts 與 _kts/<key> 是同一次 update 寫的、值一模一樣,
      //     所以「最新的 _kts」正常情況下會等於 _ts。
      //     如果 _ts 比所有 _kts 都新 → 表示**有人寫了東西卻沒更新 _kts**
      //     (還在用舊版快取的裝置),這時候挑不出是哪個 key 變的 → 一定要全抓。
      //     ⚠️ 不可以只寫「changed 是空的才全抓」:舊版裝置改的剛好是某個
      //        local 有記、remote _kts 沒更新的 key 時,changed 會是別的 key、
      //        不是空的,保險就不會啟動,那個 key 就永遠不會更新。(測試 [9] 抓到的)
      var newestKts = 0;
      Object.keys(remoteKts).forEach(function (k) {
        var v = Number(remoteKts[k]) || 0;
        if (v > newestKts) newestKts = v;
      });
      if ((remoteTs > localTs && !changed.length) || remoteTs > newestKts)
        return _readKeys().then(function (res) {
          res._kts = remoteKts;
          return res;
        });
      return _readKeys(changed).then(function (res) {
        res._kts = remoteKts;
        return res;
      });
    });
  }

  /** Read from both paths, pick whichever has data (強制拉回時用:一定全抓) */
  function readRemote() {
    return _readKeys();
  }

  /** On startup: compare timestamps, newer wins */
  // v601: 遠端清除 — 後台在 users/{uid}/_meta/wipe_ts 放一個時間,本機若還沒依這個時間清過,
  //       就把這個 uid 的本機資料 (localStorage + IDB) 全部清掉再重新載入,避免舊副本被推回雲端。
  //       用途:HUA 兩個帳號互相污染後,把 B 帳號清乾淨。
  // v716:同網域樹枝各自一個 IndexedDB (localStorage 那邊由 site.js 加站名前綴;牙醫二階 dataPath 空、維持原名)
  var IDB_NAME = window.__nbIdbName || "dental_notebooks_v1"; // 樹枝站由 site.js 給分站名稱
  var IDB_STORE = "notebooks";
  function wipeLocalForUser(uid) {
    var keys = SYNC_KEYS.slice();
    keys.forEach(function (sk) {
      try {
        localStorage.removeItem(uid + "_" + sk);
      } catch (e) {}
    });
    try {
      localStorage.removeItem(uid + "__ts");
    } catch (e) {}
    return new Promise(function (resolve) {
      try {
        var req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = function (e) {
          var db = e.target.result;
          if (!db.objectStoreNames.contains(IDB_STORE))
            db.createObjectStore(IDB_STORE);
        };
        req.onsuccess = function () {
          var db = req.result;
          try {
            var tx = db.transaction(IDB_STORE, "readwrite");
            var st = tx.objectStore(IDB_STORE);
            [
              "notebook",
              "examHistory",
              "wrongbook_state",
              "notebook_pending",
              "wrongbook_lastpos",
              "opt_marks",
            ].forEach(function (sk) {
              try {
                st.delete(uid + "_" + sk);
              } catch (e) {}
            });
            tx.oncomplete = function () {
              db.close();
              resolve(true);
            };
            tx.onerror = function () {
              db.close();
              resolve(false);
            };
          } catch (e) {
            resolve(false);
          }
        };
        req.onerror = function () {
          resolve(false);
        };
      } catch (e) {
        resolve(false);
      }
    });
  }
  function syncOnLoad() {
    if (!_db || !_userId) return Promise.resolve();
    _syncing = true;
    // v667: 先只看 _ts 與 _meta (幾個位元組)。雲端沒有比較新 → 完全不用把整包抓下來。
    return Promise.all([
      userRef().child("_ts").once("value"),
      userRef().child("_meta").once("value"),
    ])
      .then(function (r) {
        var remoteTs = r[0].val() || 0;
        var meta = r[1].val() || null;
        var localTs =
          parseInt(localStorage.getItem(_userId + "__ts") || "0") || 0;
        var wipedAt =
          parseInt(localStorage.getItem(_userId + "__wiped") || "0") || 0;
        var needWipe = !!(meta && meta.wipe_ts && meta.wipe_ts > wipedAt);
        if (!needWipe && remoteTs && localTs && remoteTs <= localTs) {
          // 本機已經是最新 → 只回一份很小的資料,下面會走「推本機上去」那條
          return { _ts: remoteTs, _meta: meta, _light: true };
        }
        return _readChanged(); // v692:只抓變動過的 key
      })
      .then(function (remote) {
        // v601: 先看有沒有遠端清除標記
        try {
          var wipeTs =
            remote && remote._meta && remote._meta.wipe_ts
              ? remote._meta.wipe_ts
              : 0;
          var wipedAt = parseInt(
            localStorage.getItem(_userId + "__wiped") || "0",
          );
          if (wipeTs && wipeTs > wipedAt) {
            console.warn("[Sync] 遠端要求清除本機舊資料", _userId, wipeTs);
            localStorage.setItem(_userId + "__wiped", String(wipeTs));
            localStorage.setItem(_userId + "__wipe_pending", String(wipeTs)); // v603: 重新載入後 skin.js 會再清一次
            var uidToWipe = _userId;
            return wipeLocalForUser(uidToWipe).then(function () {
              _syncing = false;
              window._syncWiped = true;
              if (!window._syncNoReload) location.reload();
              return { _wiped: true };
            });
          }
        } catch (e) {}
        var remoteTs = remote._ts || 0;
        var localTs = parseInt(localStorage.getItem(_userId + "__ts") || "0");
        _noteOwnTs(remoteTs); // v718(c):開站時已經對過這一版 → 等一下監聽收到同一個時間戳不用再對

        if (remoteTs > localTs) {
          _noteCloudAll(remote); // v718(e)
          SYNC_KEYS.forEach(function (sk) {
            if (remote[sk] !== undefined) {
              // 🛡 v283/v285:notebook 跟 examHistory 改寫進 IDB(localStorage 可能撞 quota),其他維持
              if (
                sk === "notebook" &&
                window._notebookIdbBridge &&
                window._notebookIdbBridge.applyRemoteNotebook
              ) {
                // v375: bridge 自己做 chapter-level merge 並寫 IDB / localStorage,sync.js 不再覆蓋
                window._notebookIdbBridge.applyRemoteNotebook(remote[sk]);
                _recordNbMax(remote[sk]); // v371 stale-device guard
              } else if (
                sk === "examHistory" &&
                window._examHistoryIdbBridge &&
                window._examHistoryIdbBridge.applyRemoteExamHistory
              ) {
                // v385: bridge 自己會 merge 後寫 IDB+localStorage,sync.js 不再覆蓋成 raw remote
                window._examHistoryIdbBridge.applyRemoteExamHistory(remote[sk]);
              } else if (
                sk === "wrongbook_state" &&
                window._wrongbookIdbBridge &&
                window._wrongbookIdbBridge.applyRemoteWrongbook
              ) {
                // v718:這裡以前還會把「雲端那份原封不動」再寫一次進本機 —— 拿掉。
                //   練習本每 2 秒會把本機那份讀回畫面;bridge 合併後的版本要等 IDB 寫完才進本機,
                //   中間這段空檔畫面拿到的是「只有別台那幾題」→ 這台自己做的題目消失,
                //   這時再存一次就永久不見 (實測:存檔慢的手機必中)。合併後的版本 bridge 自己會寫。
                window._wrongbookIdbBridge.applyRemoteWrongbook(remote[sk]);
              } else {
                try {
                  localStorage.setItem(_userId + "_" + sk, remote[sk]);
                } catch (e) {}
              }
            }
          });
          _adoptKts(remote); // v692:本機每個 key 的時間戳對齊雲端
          localStorage.setItem(_userId + "__ts", String(remoteTs));
          // v395:PULL 結束後也排程一次 push — 保證本機獨有的紀錄(bridge 合併後存在)會推回雲端
          //       不能直接 push(_syncing 還是 true),用 setTimeout 等 syncOnLoad 完成
          setTimeout(function () {
            if (!_syncing) {
              pushToFirebase()
                .then(function () {
                  localStorage.setItem(_userId + "__ts", String(Date.now()));
                })
                .catch(function (e) {
                  console.warn("[sync] PULL-then-PUSH failed", e);
                });
            }
          }, 1500);
        } else {
          return pushToFirebase().then(function () {
            localStorage.setItem(_userId + "__ts", String(Date.now()));
          });
        }
      })
      .catch(function (err) {
        console.error("[Sync] syncOnLoad error:", err);
      })
      .finally(function () {
        _syncing = false;
      });
  }

  /** Listen for changes on BOTH paths */
  function startListening() {
    stopListening();
    if (!_db || !_userId) return;

    function handleUpdate(snap) {
      if (_syncing) return;
      var val = snap.val();
      if (!val || typeof val !== "object") return;

      // Check if this is a root-level update (has _ts) or data/ update
      var hasData = false;
      var source = val;
      var remoteTs = val._ts || 0;

      _noteOwnTs(val._ts); // v718(c):這一版處理過了
      // If no _ts, it's from old data/ path — treat as new
      if (!remoteTs) remoteTs = Date.now();

      var localTs = parseInt(localStorage.getItem(_userId + "__ts") || "0");
      if (remoteTs <= localTs) {
        // v718(b):這台時間比較新 → 其他項目照舊不蓋 (它們是「新的蓋舊的」),
        //   但做題進度是逐題比時間的合併,拿到了就一定要併進來,不可以整包丟掉。
        //   (切回分頁的瞬間存了一次「做到第幾題」→ 本機時間變最新 → 剛拉回來的別台進度被丟掉,
        //    就是使用者回報「手機和平板沒同步」的那一步)
        if (typeof source.wrongbook_state === "string") {
          _noteCloudWb(source.wrongbook_state);
          var rkWb = source._kts && Number(source._kts.wrongbook_state);
          if (rkWb) _bumpLocalKts(["wrongbook_state"], rkWb);
          _applyRemoteWb(source.wrongbook_state);
        }
        return;
      }

      _noteCloudAll(source); // v718(e)
      _syncing = true;
      SYNC_KEYS.forEach(function (sk) {
        if (source[sk] !== undefined && source[sk] !== null) {
          // 🛡 v283/v285:notebook 跟 examHistory 走 IDB,其他維持 localStorage
          if (
            sk === "notebook" &&
            window._notebookIdbBridge &&
            window._notebookIdbBridge.applyRemoteNotebook
          ) {
            // v375: bridge 自己做 chapter-level merge 並寫 IDB / localStorage,sync.js 不再覆蓋
            window._notebookIdbBridge.applyRemoteNotebook(source[sk]);
            _recordNbMax(source[sk]); // v371 stale-device guard
          } else if (
            sk === "examHistory" &&
            window._examHistoryIdbBridge &&
            window._examHistoryIdbBridge.applyRemoteExamHistory
          ) {
            // v385: bridge 自己會 merge 後寫 IDB+localStorage,sync.js 不再覆蓋成 raw remote
            window._examHistoryIdbBridge.applyRemoteExamHistory(source[sk]);
          } else if (
            sk === "wrongbook_state" &&
            window._wrongbookIdbBridge &&
            window._wrongbookIdbBridge.applyRemoteWrongbook
          ) {
            // v718:不再把雲端那份原封不動寫進本機 (理由同 syncOnLoad 那一段:會洗掉這台自己的進度)
            window._wrongbookIdbBridge.applyRemoteWrongbook(source[sk]);
          } else {
            try {
              localStorage.setItem(_userId + "_" + sk, source[sk]);
            } catch (e) {}
          }
        }
      });
      _adoptKts(source); // v692:本機每個 key 的時間戳對齊雲端 (這條路的變數叫 source)
      localStorage.setItem(_userId + "__ts", String(remoteTs));
      _syncing = false;
    }

    // ═══ v667:只監聽 _ts,真的有變才抓整包 ═══
    //   以前是 userRef().on("value") 監聽整個節點,Firebase 一連上就把整包丟下來,
    //   使用者的筆記如果有好幾 MB,等於每開一次網頁就下載好幾 MB → 免費額度一個月就爆。
    //   現在:平常只收到幾個位元組的 _ts;只有雲端比本機新 (在別台裝置改過) 才抓整包。
    var _legacyChecked = false;
    function _localTs() {
      return parseInt(localStorage.getItem(_userId + "__ts") || "0") || 0;
    }
    // ═══ v693:沒在看的裝置不要一直拉資料 ═══
    //   實測:HUA 一整天讀書,一天觸發 102 次同步 —— 但大部分時候另一台是
    //   放在旁邊沒在看的。沒人看的畫面即時更新沒有任何意義,卻要付流量的錢。
    //   改成:分頁在背景就先記著「雲端有新的」,等使用者真的切回來再拉一次。
    //   中間雲端改了幾十次都只算一次,因為拉的時候本來就是拉最新的。
    var _pendingPull = "";
    var _pendingWb = false; // v718(c):背景時別台推了東西、但這台時間比較新 → 切回來只對做題進度
    function _flushPendingPull() {
      if (_pendingWb && !_pendingPull && _pageVisible()) {
        _pendingWb = false;
        _pullWbOnly();
      }
      if (!_pendingPull) return;
      var why = _pendingPull;
      _pendingPull = "";
      _pendingWb = false; // 整包拉的時候做題進度會一起對
      _pullFull(why);
    }
    // v718(c):只對做題進度 —— 讀一個數字,別台真的改過才下載它那份並逐題合併
    function _pullWbOnly() {
      if (!_db || !_userId) return;
      if (!_pageVisible()) {
        _pendingWb = true;
        return;
      }
      var cur = null;
      try {
        cur = localStorage.getItem(_userId + "_wrongbook_state");
      } catch (e) {}
      _reconcileWb(cur || "{}");
    }
    function _pageVisible() {
      try {
        return (
          typeof document === "undefined" ||
          document.visibilityState !== "hidden"
        );
      } catch (e) {
        return true;
      }
    }

    var _pullRetry = null;
    function _pullFull(reason) {
      if (_syncing) {
        // v718:這台剛好正在寫雲端 → 以前直接放棄這次通知 (之後沒人再提醒);改成等一下再試一次
        if (!_pullRetry)
          _pullRetry = setTimeout(function () {
            _pullRetry = null;
            _pullFull(reason);
          }, 900);
        return;
      }
      if (!_pageVisible()) {
        // 沒在看 → 先記著,切回來再拉 (不要更新本機時間戳,不然就永遠不拉了)
        _pendingPull = reason;
        return;
      }
      // v691:一樣只抓會用到的 key (原本是 userRef().once("value") 整包抓)
      _readChanged()
        .then(function (obj) {
          // 遠端根本沒東西 (只有 _ts / _meta 兩個殼) → 當成沒資料,跟以前 snap.val()
          // 回 null 的行為一致,不要把本機的 __ts 誤設成現在時間
          if (!obj._ts && Object.keys(obj).length <= 2) return;
          console.log("[Sync] 拉回雲端資料 (" + reason + ")");
          handleUpdate({
            val: function () {
              return obj;
            },
          });
        })
        .catch(function (e) {
          console.warn("[Sync] 拉資料失敗", e && e.message);
        });
    }
    try {
      if (typeof document !== "undefined" && document.addEventListener) {
        document.addEventListener("visibilitychange", _flushPendingPull);
        _listeners.push(function () {
          document.removeEventListener("visibilitychange", _flushPendingPull);
        });
      }
      if (typeof window !== "undefined" && window.addEventListener) {
        window.addEventListener("focus", _flushPendingPull);
        _listeners.push(function () {
          window.removeEventListener("focus", _flushPendingPull);
        });
      }
    } catch (e) {}

    var unsubTs = userRef()
      .child("_ts")
      .on("value", function (snap) {
        var remoteTs = snap.val() || 0;
        if (!remoteTs) {
          // v667: 只有「這台從來沒同步過」才去看舊路徑;已經同步過的裝置不要因為
          //   _ts 短暫讀不到就把整包 (好幾 MB) 重抓一次
          if (_localTs() > 0 || _legacyChecked) return;
          _legacyChecked = true;
          // 根節點還沒有 _ts:可能是老帳號 (資料只在舊路徑 data/) → 抓一次舊路徑
          userDataRef()
            .once("value")
            .then(function (ds) {
              var val = ds.val();
              if (!val || typeof val !== "object") return;
              _syncing = true;
              SYNC_KEYS.forEach(function (sk) {
                if (val[sk] === undefined || val[sk] === null) return;
                try {
                  localStorage.setItem(_userId + "_" + sk, val[sk]);
                } catch (e) {}
              });
              _syncing = false;
              console.log("[Sync] 從舊路徑補資料 (老帳號)");
            })
            .catch(function () {});
          return;
        }
        if (remoteTs <= _localTs()) {
          // 本機已經是最新 → 不用下載整包。
          // v718(c):但如果這個時間戳不是這台自己寫的 (= 別台剛推了東西,只是這台時間比較新),
          //   做題進度至少要對一次,不然別台的進度會一直看不到。
          if (!_ownTs[remoteTs]) _pullWbOnly();
          return;
        }
        _pullFull("雲端有新資料");
      });
    _listeners.push(function () {
      userRef().child("_ts").off("value", unsubTs);
    });
  }

  function stopListening() {
    _listeners.forEach(function (fn) {
      fn();
    });
    _listeners = [];
  }

  // ═══ v673:同步節流 (萬人審計 #5) ═══
  //   以前:每改一個東西 (每答一題、每標記一次) 就把「整包」推上去一次 —
  //         整包包含整本筆記,大的使用者一次好幾 MB,而且一秒可能推好幾次。
  //         一萬人同時用 = 每秒上千次整包寫入,資料庫會被自己打掛。
  //   現在:把改動記起來,安靜幾秒之後「只推改到的那幾個 key」,一次寫完。
  //         離開頁面前會強制送出,所以不會掉資料 (而且本機時間戳已經更新,
  //         下次開網頁比對到雲端比較舊,還會再補推一次)。
  var FLUSH_MS = 6000; // 改動之後等這麼久 (期間再有改動就一起送)
  var MAX_WAIT_MS = 20000; // 但最久不超過這麼久,免得一直打字一直延後
  var _dirtyKeys = {};
  var _flushTimer = null;
  var _dirtySince = 0;

  function _skFromKey(key) {
    if (!key || !_userId) return "";
    var prefix = _userId + "_";
    return key.indexOf(prefix) === 0 ? key.slice(prefix.length) : "";
  }

  function markDirty(sk, val) {
    if (!sk || !_db || !_userId) return;
    // v718(e):內容跟雲端一模一樣 (剛從雲端拉回來合併的、或剛推成功的) → 沒有東西要推。
    //   以前這裡照推,對面收到又合併、又推回來 → 兩台都開著就互相對推停不下來。
    try {
      var cur =
        typeof val === "string"
          ? val
          : localStorage.getItem(_userId + "_" + sk);
      if (_sameAsCloud(sk, cur)) return;
    } catch (e) {}
    _dirtyKeys[sk] = true;
    if (!_dirtySince) _dirtySince = Date.now();
    localStorage.setItem(_userId + "__ts", String(Date.now()));
    if (_flushTimer) clearTimeout(_flushTimer);
    var waited = Date.now() - _dirtySince;
    var wait = Math.max(500, Math.min(FLUSH_MS, MAX_WAIT_MS - waited));
    _flushTimer = setTimeout(function () {
      flushDirty();
    }, wait);
  }

  /** urgent = 頁面要關了 / 切到背景:不能等,立刻同步送出 (不先跟雲端對做題進度) */
  function flushDirty(urgent) {
    if (_flushTimer) {
      clearTimeout(_flushTimer);
      _flushTimer = null;
    }
    _dirtySince = 0;
    var keys = Object.keys(_dirtyKeys);
    _dirtyKeys = {};
    if (!keys.length || !_db || !_userId) return Promise.resolve();
    if (identityMismatch("flushDirty")) return Promise.resolve();
    var update = {};
    var oldUpdate = {};
    keys.forEach(function (sk) {
      var val = localStorage.getItem(_userId + "_" + sk);
      if (val === null) return;
      // v718(e):剛剛已經推過一模一樣的 (例如答完題 0.4 秒那次) → 這次不用再整包送一遍
      if (_sameAsCloud(sk, val)) return;
      update[sk] = val;
      oldUpdate[sk] = val;
    });
    if (!Object.keys(update).length) return Promise.resolve();
    function send() {
      var ts = Date.now();
      update._ts = ts;
      _syncing = true;
      _stampLocalTs(ts);
      _noteOwnTs(ts);
      return Promise.all([
        userRef().update(_stampKts(update)),
        userDataRef().update(oldUpdate),
      ])
        .then(function () {
          _noteCloudAll(update);
        })
        .catch(function (err) {
          console.error("[Sync] 批次上傳失敗:", err);
          // 失敗的 key 放回去,下次再試
          keys.forEach(function (sk) {
            _dirtyKeys[sk] = true;
          });
        })
        .finally(function () {
          _syncing = false;
        });
    }
    // v718(a):做題進度推之前先跟雲端對一次。頁面要關了就不對 (多等一趟網路,東西可能送不出去)
    if (urgent === true || typeof update.wrongbook_state !== "string")
      return send();
    return _reconcileWb(update.wrongbook_state).then(function (wb) {
      update.wrongbook_state = wb;
      oldUpdate.wrongbook_state = wb;
      return send();
    });
  }

  function onLocalChange(e) {
    if (_syncing || !_db || !_userId) return;
    if (!e.key || !isSyncKey(e.key)) return;
    var sk = _skFromKey(e.key);
    if (sk) markDirty(sk, e.newValue);
    else {
      localStorage.setItem(_userId + "__ts", String(Date.now()));
      pushToFirebase();
    }
  }

  /** 每 3 秒看一次錯題本有沒有變 (它是 IDB 存的,不會觸發 setItem) */
  var _lastPushed = "";
  function startAutoSync() {
    setInterval(function () {
      if (!_db || !_userId || _syncing) return;
      var cur = localStorage.getItem(_userId + "_wrongbook_state") || "";
      if (cur && cur !== _lastPushed) {
        _lastPushed = cur;
        markDirty("wrongbook_state");
      }
    }, 3000);
    // 關掉分頁 / 切到背景 → 把還沒送出去的立刻送出
    var flushNow = function () {
      if (Object.keys(_dirtyKeys).length) flushDirty(true);
    };
    window.addEventListener("pagehide", flushNow);
    window.addEventListener("beforeunload", flushNow);
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "hidden") flushNow();
    });
  }

  // ══════════════════════════════════════════

  /** Force pull: overwrite local with cloud data, no timestamp check */
  function forcePullFromCloud() {
    if (!_db || !_userId) return Promise.reject(new Error("尚未連線"));
    _syncing = true;
    return readRemote()
      .then(function (remote) {
        _noteCloudAll(remote); // v718(e):拉回來的就是雲端那一份,不用再推回去
        var applied = 0;
        SYNC_KEYS.forEach(function (sk) {
          if (remote[sk] !== undefined) {
            localStorage.setItem(_userId + "_" + sk, remote[sk]);
            if (sk === "notebook") _recordNbMax(remote[sk]); // v371 stale-device guard
            applied++;
          }
        });
        localStorage.setItem(
          _userId + "__ts",
          String(remote._ts || Date.now()),
        );
        return applied;
      })
      .finally(function () {
        _syncing = false;
      });
  }

  /** Force push: overwrite cloud with local data (略過 stale-device safety net) */
  function forcePushToCloud() {
    if (!_db || !_userId) return Promise.reject(new Error("尚未連線"));
    var now = Date.now();
    localStorage.setItem(_userId + "__ts", String(now));
    return pushToFirebase(true).then(function () {
      return now;
    });
  }

  /** Read remote without applying — for diff display */
  function getRemoteSnapshot() {
    if (!_db || !_userId) return Promise.reject(new Error("尚未連線"));
    return readRemote();
  }

  /** Count flagged + status entries from a wrongbook_state JSON string */
  function countMarks(stateStr) {
    if (!stateStr) return { flagged: 0, marked: 0, total: 0 };
    try {
      var obj = JSON.parse(stateStr);
      var flagged = 0,
        marked = 0,
        total = 0;
      Object.keys(obj).forEach(function (id) {
        var s = obj[id] || {};
        total++;
        if (s.flagged) flagged++;
        if (s.status && s.status !== "none") marked++;
      });
      return { flagged: flagged, marked: marked, total: total };
    } catch (e) {
      return { flagged: 0, marked: 0, total: 0 };
    }
  }

  var DentalSync = {
    init: function () {
      if (_initialized) return Promise.resolve();
      _initialized = true;
      if (!isConfigured()) return Promise.resolve();

      try {
        if (!firebase.apps.length) firebase.initializeApp(FIREBASE_CONFIG);
        _db = firebase.database();

        var origSetItem = localStorage.setItem.bind(localStorage);
        localStorage.setItem = function (key, value) {
          origSetItem(key, value);
          if (isSyncKey(key) && !_syncing) {
            onLocalChange({ key: key, newValue: value });
          }
        };

        _userId = localStorage.getItem("dental_cur_user");
        // v540: 只接受 Google uid 格式 (20+ 英數)。舊暱稱 (hua/hua_hsu) 一律不啟動 sync,
        //       等 auth.js 校正完呼叫 switchUser(uid) 再啟動 — 這樣直開練習本也不會用暱稱寫 Firebase
        if (_userId && !/^[A-Za-z0-9]{20,}$/.test(_userId)) {
          console.warn("[Sync] 舊暱稱 id,不啟動 sync,等 Google uid:", _userId);
          _userId = null;
        }
        if (_userId) {
          _lastPushed =
            localStorage.getItem(_userId + "_wrongbook_state") || "";
          startAutoSync();
          return syncOnLoad().then(function () {
            startListening();
          });
        }
      } catch (err) {
        console.error("[Sync] init error:", err);
      }
      return Promise.resolve();
    },

    switchUser: function (userId) {
      stopListening();
      // v540: 同 init,只接受 Google uid
      if (userId && !/^[A-Za-z0-9]{20,}$/.test(userId)) {
        console.warn("[Sync] switchUser 拒絕舊暱稱 id:", userId);
        _userId = null;
        return Promise.resolve();
      }
      _userId = userId;
      // v718:這些是「上一個帳號」的雲端指紋 / 已對過的版本,換人就清掉
      _cloudSig = {};
      _cloudWbStr = null;
      _cloudWbCanon = null;
      _ownTs = {};
      _ownTsList = [];
      if (_db && _userId) {
        return syncOnLoad().then(function () {
          startListening();
        });
      }
      return Promise.resolve();
    },

    pushAll: pushToFirebase,
    flushNow: flushDirty, // v673:立刻把待送的改動送出去
    // v413:輕量單 key 推送 — 標記變動只推 wrongbook_state,不要每次都把 examHistory + notebook 全部一起推
    pushOne: function (sk, payload) {
      if (!_db || !_userId) return Promise.resolve();
      if (identityMismatch("pushOne " + sk)) return Promise.resolve();
      var isWb = sk === "wrongbook_state" && typeof payload === "string";
      // v718(e):跟雲端一模一樣就不用推
      if (isWb && _wbSameAsCloud(payload)) return Promise.resolve();
      function send(val) {
        var update = {};
        update[sk] = val;
        var ts = Date.now();
        update._ts = ts;
        var oldUpdate = {};
        oldUpdate[sk] = val;
        _syncing = true;
        // v667: 送出前就把本機時間戳對齊 (以前完全沒更新 → 下次開網頁又把整包重抓一次)
        _stampLocalTs(ts);
        _noteOwnTs(ts);
        // 2026-09-15 HUA:「各個用戶的累積做題後台有真的如實寫進去嗎?」
        //   後台索引以前只算牙醫二階;樹枝的做題數由這裡順手寫進自己那一格 (users/__admin_index/<uid>/x/<站>)。
        //   規則:那一格只有本人寫得到。Worker 不用去讀每一科 (單次 50 個請求會爆)。
        if (sk === "daily_log") _writeIndexDaily(val, ts);
        return Promise.all([
          // v718(d):這裡以前沒蓋 _kts → 對面裝置分不出是哪個項目變了,只好 19 個全抓 (含整本筆記)
          userRef().update(_stampKts(update)),
          userDataRef().update(oldUpdate),
        ])
          .then(function () {
            _noteCloud(sk, val);
          })
          .catch(function (err) {
            console.error("[Sync] pushOne " + sk + " error:", err);
          })
          .finally(function () {
            _syncing = false;
          });
      }
      // 其他項目照舊「立刻同步送出」(離開頁面時存的做題位置靠這個);
      // v718(a):做題進度先跟雲端對一次,別台改過就逐題合併後再推
      if (!isWb) return send(payload);
      return _reconcileWb(payload).then(send);
    },

    forcePull: forcePullFromCloud,
    forcePush: forcePushToCloud,
    getRemoteSnapshot: getRemoteSnapshot,
    countMarks: countMarks,
    getUserId: function () {
      return _userId;
    },

    /** PIN 鎖:讀寫 users/{id}/auth/pin_hash */
    getPinHash: function (userId) {
      if (!_db) return Promise.reject(new Error("尚未連線"));
      return _db
        .ref("users/" + userId + "/auth/pin_hash")
        .once("value")
        .then(function (snap) {
          return snap.val();
        });
    },
    setPinHash: function (userId, hash) {
      if (!_db) return Promise.reject(new Error("尚未連線"));
      return _db.ref("users/" + userId + "/auth/pin_hash").set(hash);
    },

    getStatus: function () {
      return {
        connected: !!(_db && _userId),
        userId: _userId,
        configured: isConfigured(),
      };
    },

    renderUI: function (containerSelector) {
      var container =
        typeof containerSelector === "string"
          ? document.querySelector(containerSelector)
          : containerSelector;
      if (!container) return;
      var status = this.getStatus();
      var ver =
        typeof window !== "undefined" && window.APP_VERSION
          ? '<span class="sync-btn" style="color:#7c3aed;border-color:#ddd6fe;background:#faf5ff" title="目前版本">' +
            window.APP_VERSION +
            "</span>"
          : "";
      if (status.connected) {
        container.innerHTML =
          '<span class="sync-btn" style="color:#16a34a;border-color:#bbf7d0">🟢 同步中</span>' +
          ver;
      } else {
        container.innerHTML = ver;
      }
    },
  };

  window.DentalSync = DentalSync;
})();
