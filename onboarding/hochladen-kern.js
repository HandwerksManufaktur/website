/* HWM-Hochladen-Kern (13.12.2026) — EINE Upload-Maschine für beide Onboarding-Formulare und die Hochladen-Links.
 *
 * Anlass: Arturis Onboarding (Call 08.12.2026). Am Handy blieb der Upload nach 15 Minuten bei 20 % stehen, sobald der
 * Bildschirm in den Standby ging. Nach dem Neustart waren alle Fotos weg und er musste sie erneut aus der Mediathek
 * heraussuchen, beim zweiten Versuch flog er ganz raus, erst der dritte klappte.
 *
 * Was der Kern dagegen tut:
 *  - Jede ausgewählte Datei liegt sofort im Gerätespeicher (IndexedDB). Neu laden, Tab weg, Akku leer: die Auswahl
 *    bleibt, niemand sucht Fotos zweimal heraus. Fertig hochgeladene Dateien werden aus dem Speicher gelöscht.
 *  - Hochladen direkt an Google (Resumable Upload) in 4-MB-Stücken, 3 Dateien gleichzeitig, mit echtem Fortschritt.
 *  - Jedes Stück hat ein Zeitlimit und wird bei Abbruch automatisch wiederholt. Nach einer Unterbrechung fragt der Kern
 *    den echten Stand bei Google ab und macht an genau der Stelle weiter; fertige Dateien gehen nie doppelt hoch.
 *  - Während des Hochladens bleibt der Bildschirm an (Wake Lock). Kommt der Tab aus dem Standby zurück, laufen hängende
 *    Anfragen sofort neu an, statt minutenlang zu warten.
 *
 * Quelle: system/apps/hochladen/kern.js — `python3 system/apps/hochladen/bauen.py` kopiert sie in beide Website-Repos
 * (onboarding/hochladen-kern.js) und in den Worker. Nie die Kopien bearbeiten.
 */
(function (w) {
  'use strict';
  if (w.HWMHoch) return;
  var STUECK = 4 * 1024 * 1024;      // Vielfaches von 256 KiB (Vorgabe Google)
  var ZEITLIMIT = 120000;            // ein Stück darf höchstens 2 Min dauern, sonst neu
  var MAX_VERSUCHE = 60;             // ~25 Min Wiederholen, dann „bitte nochmal tippen“

  // ── IndexedDB (zwei Speicher: meta = klein, oft geschrieben · blob = Datei, einmal geschrieben) ──
  function oeffne(name) {
    return new Promise(function (ok, nein) {
      if (!w.indexedDB) return nein(new Error('kein IndexedDB'));
      var r = w.indexedDB.open(name, 1);
      r.onupgradeneeded = function () {
        var db = r.result;
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('blob')) db.createObjectStore('blob');
      };
      r.onsuccess = function () { ok(r.result); };
      r.onerror = function () { nein(r.error); };
      r.onblocked = function () { nein(new Error('blockiert')); };
    });
  }
  function tx(db, store, modus, fn) {
    return new Promise(function (ok, nein) {
      var t;
      try { t = db.transaction(store, modus); } catch (e) { return nein(e); }
      var s = t.objectStore(store), erg;
      var r = fn(s);
      if (r) r.onsuccess = function () { erg = r.result; };
      t.oncomplete = function () { ok(erg); };
      t.onerror = function () { nein(t.error); };
      t.onabort = function () { nein(t.error || new Error('abgebrochen')); };
    });
  }
  function tx2(db, fn) {
    return new Promise(function (ok, nein) {
      var t;
      try { t = db.transaction(['meta', 'blob'], 'readwrite'); } catch (e) { return nein(e); }
      fn(t.objectStore('meta'), t.objectStore('blob'));
      t.oncomplete = function () { ok(); };
      t.onerror = function () { nein(t.error); };
      t.onabort = function () { nein(t.error || new Error('abgebrochen')); };
    });
  }
  function zufall() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 10); }
  function schluessel(f, gruppe) { return gruppe + '|' + f.name + '|' + f.size + '|' + (f.lastModified || 0); }

  function Hoch(o) {
    this.o = o || {};
    this.par = this.o.parallel || 3;
    this.eintraege = [];
    this.verloren = [];
    this.db = null;
    this.laeuft = false;
    this.aktiv = {};          // id → { xhr }
    this.rate = 0;            // Bytes/s (gleitend)
    this._wl = null;
    this._wecker = [];
    var self = this;
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && self.laeuft) { self._sperre(); self._weckeAlle(true); }
    });
    w.addEventListener('online', function () { if (self.laeuft) self._weckeAlle(false); });
    w.addEventListener('beforeunload', function (e) {
      if (self.laeuft && self.offen().length) { e.preventDefault(); e.returnValue = ''; return ''; }
    });
  }

  Hoch.prototype.bereit = function () {
    var self = this;
    if (this._bereit) return this._bereit;
    this._bereit = oeffne(this.o.db || 'hwm-hoch').then(function (db) {
      self.db = db;
      return tx(db, 'meta', 'readonly', function (s) { return s.getAll(); });
    }).then(function (metas) {
      metas = (metas || []).sort(function (a, b) { return (a.t || 0) - (b.t || 0); });
      return Promise.all(metas.map(function (m) {
        if (m.status === 'fertig') return m;
        return tx(self.db, 'blob', 'readonly', function (s) { return s.get(m.id); }).then(function (b) {
          if (b) { m.datei = b; if (m.status === 'laeuft') m.status = 'wartet'; }
          else m.status = 'verloren';
          return m;
        }, function () { m.status = 'verloren'; return m; });
      }));
    }).then(function (metas) {
      // Vor dem Laden schon gewählte Dateien: Ist dieselbe Datei gespeichert, übernimmt das FRÜHE Objekt (auf das die
      // Anzeige zeigt) Kennung und Stand des gespeicherten. So gibt es jede Datei genau einmal, nichts Gesichertes wird gelöscht.
      var vorher = self.eintraege, frueh = {}, uebernommen = [];
      vorher.forEach(function (m) { frueh[m.k] = m; });
      metas = metas.map(function (d) {
        var e = frueh[d.k];
        if (!e || uebernommen.indexOf(e) > -1) return d;
        if (e.status === 'laeuft' || e.url) { self._loesche(d.id); uebernommen.push(e); return null; }   // läuft schon: bleibt
        var dat = e.datei || d.datei;
        for (var x in d) if (x !== 'datei') e[x] = d[x];
        e.datei = dat;
        if (e.status === 'verloren' || e.status === 'laeuft') e.status = 'wartet';
        uebernommen.push(e);
        return e;
      }).filter(Boolean);
      self.eintraege = metas.filter(function (m) { return m.status !== 'verloren'; })
        .concat(vorher.filter(function (m) { return uebernommen.indexOf(m) < 0; }));
      // Gilt eine früh gewählte Datei als verloren, ist sie jetzt wieder da: dann nicht mehr als verloren melden.
      var daK = {}; self.eintraege.forEach(function (m) { daK[m.k] = 1; });
      metas = metas.filter(function (m) { return !(m.status === 'verloren' && daK[m.k]) || (self._loesche(m.id), false); });
      // Dateien, die beim Abbruch noch nicht im Gerätespeicher lagen: Namen merken, damit die Seite gezielt nachfragt.
      self.verloren = metas.filter(function (m) { return m.status === 'verloren'; }).map(function (m) { return { name: m.name, gruppe: m.gruppe }; });
      return self.eintraege;
    }).catch(function () { self.db = null; return self.eintraege; });
    return this._bereit;
  };

  Hoch.prototype._speichereMeta = function (m) {
    if (!this.db || m._weg) return Promise.resolve();
    var k = {}; for (var x in m) if (x !== 'datei' && x.charAt(0) !== '_') k[x] = m[x];
    return tx(this.db, 'meta', 'readwrite', function (s) { return s.put(k); }).catch(function () {});
  };
  Hoch.prototype._loesche = function (id) {
    if (!this.db) return Promise.resolve();
    var db = this.db;
    return tx(db, 'blob', 'readwrite', function (s) { return s.delete(id); }).catch(function () {})
      .then(function () { return tx(db, 'meta', 'readwrite', function (s) { return s.delete(id); }); }).catch(function () {});
  };

  // Dateien aufnehmen. Gleiche Datei in derselben Gruppe kommt nicht doppelt rein.
  Hoch.prototype.hinzu = function (dateien, gruppe, info) {
    var self = this, neu = [];
    var da = {};
    this.eintraege.forEach(function (m) { da[m.k] = 1; });
    Array.prototype.forEach.call(dateien || [], function (f) {
      if (!f || !f.size) return;                       // Ordner-Einträge / 0-Byte-Dateien lässt Drive scheitern
      var k = schluessel(f, gruppe);
      if (da[k]) return; da[k] = 1;
      var m = { id: zufall(), k: k, gruppe: gruppe, name: f.name || 'datei', mime: f.type || 'application/octet-stream',
                size: f.size, lm: f.lastModified || 0, t: Date.now() + neu.length, status: 'wartet', pos: 0, info: info || null };
      m.datei = f;
      neu.push(m); self.eintraege.push(m);
    });
    if (neu.length && w.navigator.storage && w.navigator.storage.persist) { try { w.navigator.storage.persist(); } catch (e) {} }
    // Gerätespeicher im Hintergrund (Datei einmal, dann Meta). Klappt das nicht, läuft alles trotzdem aus dem Arbeitsspeicher.
    // Erst ALLE Namen in einem Rutsch (dann weiß die Seite nach einem Abbruch genau, was fehlt), dann Datei für Datei.
    this._speicherKette = (this._speicherKette || Promise.resolve()).then(function () { return self.bereit(); }).then(function () {
      var drin = neu.filter(function (m) { return self.eintraege.indexOf(m) > -1; });
      if (!drin.length) return;
      if (!self.db) { drin.forEach(function (m) { m._nurSpeicher = true; }); self.speicherFehler = true; self._melde(); return; }
      return tx(self.db, 'meta', 'readwrite', function (s) {
        drin.forEach(function (m) { var k = {}; for (var x in m) if (x !== 'datei' && x.charAt(0) !== '_') k[x] = m[x]; s.put(k); });
      }).then(function () {
        return drin.reduce(function (p, m) {
          return p.then(function () {
            if (self.eintraege.indexOf(m) < 0 || !m.datei || m.status === 'fertig') return;
            return tx(self.db, 'blob', 'readwrite', function (s) { return s.put(m.datei, m.id); })
              .then(function () { m._gesichert = true; })
              .catch(function () { m._nurSpeicher = true; self.speicherFehler = true; self._melde(); });
          });
        }, Promise.resolve());
      }, function () { drin.forEach(function (m) { m._nurSpeicher = true; }); self.speicherFehler = true; self._melde(); });
    });
    this._melde();
    return neu;
  };

  Hoch.prototype.entfernen = function (m) {
    var i = this.eintraege.indexOf(m);
    if (i > -1) this.eintraege.splice(i, 1);
    m._weg = true;                                       // auch während Start-, Stand-Abfrage oder Wartepause
    var a = this.aktiv[m.id]; if (a && a.xhr) { try { a.xhr.abort(); } catch (e) {} }
    this._loesche(m.id);
    this._melde();
  };
  Hoch.prototype.setze = function (m, felder) { for (var x in felder) m[x] = felder[x]; return this._speichereMeta(m); };
  Hoch.prototype.gruppe = function (g) { return this.eintraege.filter(function (m) { return m.gruppe === g; }); };
  Hoch.prototype.offen = function () { return this.eintraege.filter(function (m) { return m.status === 'wartet' || m.status === 'laeuft'; }); };
  Hoch.prototype.alles = function () { return this.eintraege.slice(); };
  // Alles vergessen (nach erfolgreichem Absenden).
  Hoch.prototype.leeren = function () {
    var self = this;
    this.eintraege.slice().forEach(function (m) { self.entfernen(m); });
    if (this.db) { tx(this.db, 'meta', 'readwrite', function (s) { return s.clear(); }).catch(function () {});
                   tx(this.db, 'blob', 'readwrite', function (s) { return s.clear(); }).catch(function () {}); }
  };

  Hoch.prototype.stand = function () {
    var g = 0, f = 0, n = 0, nf = 0, fe = 0;
    this.eintraege.forEach(function (m) {
      if (m.status === 'fehler') { fe++; return; }
      n++; g += m.size;
      if (m.status === 'fertig') { nf++; f += m.size; } else f += Math.min(m.size, (m.pos || 0) + (m._live || 0));
    });
    var rest = this.rate > 1000 ? Math.round((g - f) / this.rate) : null;
    return { bytes: g, fertigBytes: f, dateien: n, fertig: nf, fehler: fe, laeuft: this.laeuft, speicherFehler: !!this.speicherFehler,
             prozent: g ? Math.min(100, Math.floor(f / g * 100)) : 100, restSek: rest, wartetAufNetz: !!this._netzweg };
  };
  Hoch.prototype._melde = function () {
    var self = this;
    if (this._meldePlan) return;
    this._meldePlan = setTimeout(function () { self._meldePlan = null; if (self.o.onAenderung) self.o.onAenderung(self.stand(), self); }, 120);
  };

  Hoch.prototype._sperre = function () {
    var self = this;
    try {
      if (!self._wl && w.navigator.wakeLock && document.visibilityState === 'visible') {
        w.navigator.wakeLock.request('screen').then(function (l) {
          self._wl = l; l.addEventListener('release', function () { self._wl = null; });
          if (!self.laeuft) { try { l.release(); } catch (e) {} }
        }).catch(function () {});
      }
    } catch (e) {}
  };
  Hoch.prototype._entsperre = function () { if (this._wl) { try { this._wl.release(); } catch (e) {} this._wl = null; } };

  // Wartepausen, die bei Rückkehr in den Tab oder wieder da seiendem Netz sofort enden.
  Hoch.prototype._warte = function (ms) {
    var self = this;
    return new Promise(function (ok) {
      var t = setTimeout(fertig, ms);
      function fertig() { clearTimeout(t); var i = self._wecker.indexOf(fertig); if (i > -1) self._wecker.splice(i, 1); ok(); }
      self._wecker.push(fertig);
    });
  };
  Hoch.prototype._weckeAlle = function (abbrechen) {
    var self = this;
    this._wecker.slice().forEach(function (f) { f(); });
    if (abbrechen) {
      // Nach dem Standby hängen offene Anfragen oft still: abbrechen, Stand holen, weiter.
      Object.keys(this.aktiv).forEach(function (id) {
        var a = self.aktiv[id];
        if (a && a.xhr && Date.now() - a.seit > 4000) { try { a.xhr.abort(); } catch (e) {} }
      });
    }
  };

  function sende(self, m, url, start, ende) {
    return new Promise(function (ok, nein) {
      var x = new XMLHttpRequest();
      self.aktiv[m.id] = { xhr: x, seit: Date.now() };
      var t0 = Date.now(), b0 = 0;
      x.open('PUT', url, true);
      x.timeout = ZEITLIMIT;
      x.setRequestHeader('Content-Range', 'bytes ' + start + '-' + (ende - 1) + '/' + m.size);
      x.upload.onprogress = function (e) {
        m._live = e.loaded; self.aktiv[m.id].seit = Date.now();
        var dt = (Date.now() - t0) / 1000;
        if (dt > 0.5) { var r = (e.loaded - b0) / dt; self.rate = self.rate ? self.rate * 0.8 + r * 0.2 : r; t0 = Date.now(); b0 = e.loaded; }
        self._melde();
      };
      x.onload = function () { delete self.aktiv[m.id]; m._live = 0; ok({ status: x.status, range: x.getResponseHeader('Range') }); };
      x.onerror = function () { delete self.aktiv[m.id]; m._live = 0; nein({ weich: true, grund: 'netz' }); };
      x.ontimeout = function () { delete self.aktiv[m.id]; m._live = 0; nein({ weich: true, grund: 'zeit' }); };
      x.onabort = function () { delete self.aktiv[m.id]; m._live = 0; nein({ weich: true, grund: 'abbruch' }); };
      x.send(m.datei.slice(start, ende));
    });
  }

  function mitZeit(p, ms) {
    return new Promise(function (ok, nein) {
      var t = setTimeout(function () { nein({ weich: true, grund: 'zeit' }); }, ms || ZEITLIMIT);
      p.then(function (x) { clearTimeout(t); ok(x); }, function () { clearTimeout(t); nein({ weich: true, grund: 'netz-umweg' }); });
    });
  }

  Hoch.prototype._eine = async function (m) {
    // Gibt es schon eine Sitzung, erst bei Google nachfragen (auch bei 0 Bytes): sie kann längst fertig sein, nur der
    // Stand war vor dem Schließen nicht mehr gespeichert. Sonst entstünde dieselbe Datei doppelt.
    var self = this, o = this.o, versuche = 0, unsicher = !!m.url;
    m.status = 'laeuft'; this._speichereMeta(m); this._melde();
    while (true) {
      if (m._weg) return;
      try {
        if (!m.url) {
          m.pos = 0;
          var neuUrl = await mitZeit(Promise.resolve().then(function () { return o.start(m); }), 30000);
          if (m._weg) return;
          m.url = neuUrl;
          if (!m.url) throw { weich: true, grund: 'keine Sitzung' };
          await this._speichereMeta(m);
        } else if (unsicher && o.stand) {
          var frage = function () { return mitZeit(Promise.resolve().then(function () { return o.stand(m); }), 30000).catch(function () { return null; }); };
          var st = await frage();                          // { pos, fertig, weg }
          if (m._weg) return;
          // Ein Stück aus dem vorigen Versuch kann bei Google noch ankommen (die Seite ist weg, der Server schreibt weiter).
          // Zwei letzte Stücke gleichzeitig ergeben bei Google ZWEI Dateien (gemessen 13.12.2026). Darum erst warten, bis
          // sich der Stand nicht mehr bewegt, dann weitermachen.
          for (var ruhe = 0; ruhe < 10 && st && typeof st.pos === 'number' && !st.fertig && !st.weg; ruhe++) {
            await this._warte(4000);
            if (m._weg) return;
            var st2 = await frage();
            if (!st2 || st2.weg || st2.fertig || st2.pos !== st.pos) { st = st2 || st; if (!st2 || st2.weg || st2.fertig) break; continue; }
            break;
          }
          if (st && st.fertig) { m.pos = m.size; break; }
          if (st && st.weg) { m.url = null; unsicher = false; continue; }
          if (st && typeof st.pos === 'number') {
            if (st.pos >= m.size) throw { weich: true, grund: 'unklar' };   // nur ein bestätigter Abschluss zählt
            m.pos = st.pos;
          }
        }
        unsicher = false;
        while (m.pos < m.size) {
          var ende = Math.min(m.pos + STUECK, m.size);
          var r = (self._proxy && o.proxy) ? await mitZeit(o.proxy(m, m.pos, ende)) : await sende(self, m, m.url, m.pos, ende);
          if (m._weg) return;
          if (!self._proxy) self._direktOk = true;
          if (r.status === 308) {
            var neuPos = r.range ? parseInt(r.range.split('-')[1], 10) + 1 : ende;
            if (isNaN(neuPos)) neuPos = ende;
            // Letztes Stück, aber Google meldet „noch nicht komplett“ (oder sagt nicht, wie weit): Stand abfragen,
            // nie einfach als fertig werten.
            if (neuPos >= m.size) { unsicher = true; throw { weich: true, grund: 'unklar' }; }
            m.pos = neuPos;
          } else if (r.status === 200 || r.status === 201) {
            m.pos = m.size;
          } else if (r.status === 404 || r.status === 410) {
            m.url = null; throw { weich: true, grund: 'Sitzung abgelaufen' };
          } else if (r.status === 0 || r.status === 429 || r.status >= 500) {
            throw { weich: true, grund: 'Server ' + r.status };
          } else {
            throw { hart: true, grund: 'Google ' + r.status };
          }
          versuche = 0; self._netzweg = false;
          this._speichereMeta(m); this._melde();
        }
        break;
      } catch (e) {
        if (m._weg) return;
        if (e && e.hart) { m.status = 'fehler'; m.fehler = e.grund; this._speichereMeta(m); this._melde(); return; }
        // Direkt-Upload von Google abgewiesen (CORS, z. B. alter Worker ohne Origin)? Dann über den Worker-Umweg weiter.
        if (e && e.grund === 'netz' && o.proxy && !self._direktOk && !self._proxy && w.navigator.onLine !== false) {
          m._cors = (m._cors || 0) + 1;
          if (m._cors >= 2) { self._proxy = true; versuche = 0; continue; }
        }
        versuche++; unsicher = !!m.url; self._netzweg = true; this._melde();
        if (versuche > MAX_VERSUCHE) { m.status = 'fehler'; m.fehler = (e && e.grund) || 'Netz'; this._speichereMeta(m); this._melde(); return; }
        await this._warte(Math.min(20000, 800 * Math.pow(2, Math.min(versuche, 5))));
        if (m._weg) return;
      }
    }
    if (m._weg) return;
    m.status = 'fertig'; m.pos = m.size; self._netzweg = false;
    delete m.datei;
    if (this.db) {
      var k = {}; for (var x in m) if (x !== 'datei' && x.charAt(0) !== '_') k[x] = m[x];
      await tx2(this.db, function (ms, bs) { ms.put(k); bs.delete(m.id); }).catch(function () {});
    }
    this._melde();
    if (o.onFertig) { try { o.onFertig(m); } catch (e) {} }
  };

  // Stand aus dem Gerätespeicher nachziehen (ein zweiter Tab kann inzwischen Dateien fertig hochgeladen haben).
  Hoch.prototype._auffrischen = function () {
    var self = this;
    if (!this.db) return Promise.resolve();
    return tx(this.db, 'meta', 'readonly', function (s) { return s.getAll(); }).then(function (metas) {
      var je = {}; (metas || []).forEach(function (x) { je[x.id] = x; });
      self.eintraege.forEach(function (m) {
        if (m.status === 'fertig' || m.status === 'laeuft') return;
        var d = je[m.id];
        if (d && d.status === 'fertig') { m.status = 'fertig'; m.pos = m.size; delete m.datei; return; }
        if (d && d.url && !m.url) { m.url = d.url; m.pos = d.pos || 0; }
      });
    }).catch(function () {});
  };

  // Alles Offene hochladen. Löst auf, wenn nichts mehr wartet: { fertig: [...], fehler: [...] }.
  // Über mehrere Tabs hinweg lädt immer nur einer (Web Locks), der andere wartet und übernimmt danach den Stand.
  Hoch.prototype.los = function (filter) {
    var self = this;
    if (this._lauf) return this._lauf;
    this.laeuft = true; this._sperre(); this._melde();
    // Dateien, die nach einem Fehler erneut gestartet werden, bekommen eine neue Chance.
    this.eintraege.forEach(function (m) { if (m.status === 'fehler' && (!filter || filter(m))) { m.status = 'wartet'; m.fehler = null; } });
    function arbeit() {
      return self._auffrischen().then(function () {
        return new Promise(function (ok) {
          var slots = 0, zu = false;
          function naechste() {
            if (zu) return;
            while (slots < self.par) {
              var naechsteDatei = self.eintraege.filter(function (x) { return x.status === 'wartet' && (!filter || filter(x)); })[0];
              if (!naechsteDatei) break;
              slots++;
              (function (m) {                                // je Datei eigener Bezug (sonst hängt der Lauf)
                m.status = 'laeuft';
                self._eine(m).catch(function () {}).then(function () {
                  slots--;
                  if (m._weg && m.status === 'laeuft') m.status = 'weg';
                  if (m.status === 'laeuft') m.status = 'wartet';
                  naechste();
                });
              })(naechsteDatei);
            }
            if (slots === 0) {
              zu = true;
              var alle = self.eintraege.filter(function (x) { return !filter || filter(x); });
              ok({ fertig: alle.filter(function (x) { return x.status === 'fertig'; }),
                   fehler: alle.filter(function (x) { return x.status === 'fehler'; }) });
            }
          }
          naechste();
        });
      });
    }
    var sperre = w.navigator.locks && w.navigator.locks.request;
    var p = (sperre ? w.navigator.locks.request('hwm-hoch:' + (this.o.db || 'hwm-hoch'), arbeit) : arbeit())
      .catch(function () { return arbeit(); })
      .then(function (erg) {
        self.laeuft = false; self._lauf = null; self._entsperre(); self._melde();
        return erg;
      });
    this._lauf = p;
    return p;
  };

  // Kleine Helfer für die Anzeige
  // Liste je Datei (Formulare): Name → Ziel · Prozent / ✓ / ⚠. Was hängt, sieht man sofort.
  Hoch.liste = function (el, hoch, filter) {
    if (!el || !hoch) return;
    var alle = hoch.alles().filter(function (m) { return !filter || filter(m); });
    if (!alle.length) { el.innerHTML = ''; return; }
    var rang = { laeuft: 0, fehler: 1, wartet: 2, fertig: 3 };
    function rg(x) { return x.status in rang ? rang[x.status] : 9; }
    alle.sort(function (a, b) { return rg(a) - rg(b) || (a.t || 0) - (b.t || 0); });
    var html = '';
    alle.slice(0, 60).forEach(function (m) {
      var p = m.status === 'fertig' ? '✓' : m.status === 'fehler' ? '⚠ nochmal' : m.status === 'laeuft'
        ? Math.min(99, Math.floor(((m.pos || 0) + (m._live || 0)) / (m.size || 1) * 100)) + ' %' : 'wartet';
      var farbe = m.status === 'fertig' ? 'var(--accent)' : m.status === 'fehler' ? '#c0392b' : 'var(--muted)';
      var n = String(m.name || ''); if (n.length > 26) n = n.slice(0, 24) + '…';
      html += '<div style="display:flex;gap:8px;justify-content:space-between;font-size:13px;line-height:1.45;padding:3px 0;border-bottom:1px solid rgba(127,127,127,.15)">'
        + '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text)">' + esc(n) + ' <span style="color:var(--muted)">→ ' + esc(m.zielName || 'Sonstiges') + '</span></span>'
        + '<b style="flex:none;color:' + farbe + ';font-weight:600">' + p + '</b></div>';
    });
    if (alle.length > 60) html += '<div style="font-size:13px;color:var(--muted);padding-top:4px">… und ' + (alle.length - 60) + ' weitere</div>';
    el.innerHTML = html;
  };
  function esc(t) { return String(t).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  Hoch.speicherHinweis = 'Achtung: Dieser Browser kann die Fotos nicht zwischenspeichern (z. B. privater Modus). Bitte die Seite bis zum Ende offen lassen.';
  Hoch.mb = function (b) { return b >= 1073741824 ? (b / 1073741824).toFixed(1).replace('.', ',') + ' GB' : b >= 1048576 ? Math.round(b / 1048576) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB'; };
  Hoch.rest = function (s) { if (s == null) return ''; if (s < 50) return 'gleich fertig'; var mi = Math.round(s / 60); return 'noch ca. ' + (mi <= 1 ? '1 Minute' : mi + ' Minuten'); };
  // Text für den Fortschritt, gleich in Formular und Hochladen-Seite.
  Hoch.zeile = function (st) {
    if (!st.dateien) return '';
    if (st.fertig >= st.dateien) return 'Alle ' + st.dateien + ' Dateien sind angekommen.';
    var t = st.fertig + ' von ' + st.dateien + ' Dateien · ' + Hoch.mb(st.fertigBytes) + ' von ' + Hoch.mb(st.bytes);
    if (st.wartetAufNetz) return t + ' · Verbindung kurz weg, es geht von selbst weiter';
    var r = Hoch.rest(st.restSek); return r ? t + ' · ' + r : t;
  };
  Hoch.version = '2026-12-13';
  w.HWMHoch = Hoch;
})(window);
