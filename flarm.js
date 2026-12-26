// Reads FLARM/NMEA lines and works out which aircraft climbs best in a thermal.
// No screen code here, so test.html can check it.
'use strict';

const Flarm = (() => {
  const WINDOW_S = 30;       // climb is averaged over this time
  const MIN_SPAN_S = 15;     // shorter than this is no average yet
  const CIRCLE_DEG = 240;    // turned at least this much within the window: circling
  const HIDE_S = 20;         // not heard for this long: gone from the screen
  const FORGET_S = 60;       // and its history is dropped
  const NO_THERMAL_TYPES = ['2', '3', '4', '5', '8', '9', 'C', 'D', 'E', 'F'];  // engines, parachutes, obstacles

  const norm180 = d => ((d + 180) % 360 + 360) % 360 - 180;
  const deg = r => r * 180 / Math.PI;
  const rad = d => d * Math.PI / 180;
  const num = s => (s === undefined || s === '' || isNaN(s)) ? null : Number(s);
  const mean = a => a.reduce((x, y) => x + y, 0) / a.length;

  function checksum(body) {
    let x = 0;
    for (let i = 0; i < body.length; i++) x ^= body.charCodeAt(i);
    return x.toString(16).toUpperCase().padStart(2, '0');
  }
  const sentence = body => '$' + body + '*' + checksum(body);

  function latLon(value, side) {
    const v = num(value);
    if (v === null) return null;
    const d = Math.floor(v / 100) + (v % 100) / 60;
    return side === 'S' || side === 'W' ? -d : d;
  }

  // 0 is ahead, minus is left: "10 uur"
  function clock(rel) {
    return Math.round(((rel + 360) % 360) / 30) % 12 || 12;
  }

  class Tracker {
    constructor(maxClimb = 5) {
      this.maxClimb = maxClimb;
      this.reset();
    }

    reset() {
      this.targets = new Map();
      this.own = {};
      this.pflau = null;
      this.bestId = null;
      this.lines = 0;
      this.bad = 0;
      this.types = {};
      // to find out why a display shows everything on one side
      this.sides = { pflau: { left: 0, right: 0, none: 0 }, pflaa: { left: 0, right: 0 }, differ: 0, compared: 0 };
    }

    // t in seconds. Returns the sentence type, or null when the line is not readable.
    handle(raw, t) {
      const line = raw.trim();
      if (!line) return null;
      this.lines++;
      const m = line.match(/^\$([^*]*)\*([0-9A-Fa-f]{2})$/);
      if (!m || checksum(m[1]) !== m[2].toUpperCase()) {
        this.bad++;
        return null;
      }
      const f = m[1].split(',');
      const type = f[0];
      this.types[type] = (this.types[type] || 0) + 1;
      if (type === 'PFLAA') this.pflaa(f, t);
      else if (type === 'PFLAU') this.pflauLine(f, t);
      else if (type === 'PNANO') this.own.nano = { t, alt: num(f[1]), press: num(f[2]), bank: num(f[3]), pitch: num(f[4]), temp: num(f[5]), hum: num(f[6]), logging: f[7] === '1' };
      else if (/^G.RMC$/.test(type) && f[2] === 'A') {
        const speed = (num(f[7]) || 0) * 0.514444;
        const track = num(f[8]);
        this.own.gps = { t, lat: latLon(f[3], f[4]), lon: latLon(f[5], f[6]), speed, track: speed > 2 ? track : null };
      } else if (/^G.GGA$/.test(type) && num(f[6])) this.own.gga = { t, alt: num(f[9]) };
      return type;
    }

    track(t) {
      const g = this.own.gps;
      return g && t - g.t < 5 ? g.track : null;
    }

    altitude(t) {
      const { nano, gga } = this.own;
      if (nano && t - nano.t < 5 && nano.alt !== null) return nano.alt;
      return gga && t - gga.t < 5 ? gga.alt : null;
    }

    relative(target, t) {
      const own = this.track(t);
      return target.east === null || own === null ? null : norm180(target.bearing - own);
    }

    pflauLine(f, t) {
      const rel = num(f[6]);
      this.pflau = { t, rx: num(f[1]), tx: num(f[2]), gps: num(f[3]), alarm: num(f[5]) || 0, rel, vert: num(f[8]), dist: num(f[9]), id: f[10] || '' };
      const s = this.sides.pflau;
      if (rel === null) s.none++;
      else if (rel < 0) s.left++;
      else if (rel > 0) s.right++;
      // the same aircraft in both sentences must be on the same side
      const target = this.targets.get(this.pflau.id);
      if (rel !== null && target && t - target.t < 2) {
        const calc = this.relative(target, t);
        if (calc !== null && Math.abs(calc) > 30 && Math.abs(calc) < 150) {
          this.sides.compared++;
          if (Math.sign(calc) !== Math.sign(rel)) this.sides.differ++;
        }
      }
    }

    pflaa(f, t) {
      const id = f[6] || 'ONBEKEND';
      const north = num(f[2]), east = num(f[3]), vert = num(f[4]);
      if (north === null) return;
      let a = this.targets.get(id);
      if (!a || t - a.t > FORGET_S || t < a.t) {
        a = { id, hist: [], first: t };
        this.targets.set(id, a);
      }
      Object.assign(a, {
        t, alarm: num(f[1]) || 0, north, east, vert,
        dist: east === null ? Math.abs(north) : Math.hypot(north, east),
        bearing: east === null ? null : (deg(Math.atan2(east, north)) + 360) % 360,
        track: num(f[7]), speed: num(f[9]), climb: num(f[10]), type: (f[11] || '').toUpperCase(),
      });
      const rel = this.relative(a, t);
      if (rel !== null) this.sides.pflaa[rel < 0 ? 'left' : 'right']++;

      const alt = this.altitude(t);
      const g = this.own.gps;
      const pos = g && g.lat !== null && t - g.t < 3 && east !== null
        ? { n: g.lat * 111320 + north, e: g.lon * 111320 * Math.cos(rad(g.lat)) + east } : null;
      const last = a.hist[a.hist.length - 1];
      if (last && t - last.t < 0.5) a.hist.pop();
      a.hist.push({ t, climb: a.climb, alt: alt === null || vert === null ? null : alt + vert, speed: a.speed, track: a.track, pos });
      while (a.hist.length && t - a.hist[0].t > WINDOW_S) a.hist.shift();
    }

    // Total turn in degrees. Without a track (stealth) it is taken from the positions.
    turned(hist) {
      let courses = hist.filter(h => h.track !== null).map(h => ({ t: h.t, c: h.track }));
      if (courses.length < 5) {
        courses = [];
        let from = null;
        for (const h of hist) {
          if (!h.pos) continue;
          if (!from) { from = h; continue; }
          const dn = h.pos.n - from.pos.n, de = h.pos.e - from.pos.e;
          if (Math.hypot(dn, de) < 20) continue;
          courses.push({ t: h.t, c: deg(Math.atan2(de, dn)) });
          from = h;
        }
      }
      let sum = 0;
      for (let i = 1; i < courses.length; i++) {
        if (courses[i].t - courses[i - 1].t < 8) sum += norm180(courses[i].c - courses[i - 1].c);
      }
      return Math.abs(sum);
    }

    // { avg, est, circling, ok, why }: ok means a real thermal climb
    climb(a, t) {
      const h = a.hist.filter(x => t - x.t <= WINDOW_S);
      const span = h.length ? h[h.length - 1].t - h[0].t : 0;
      const known = h.filter(x => x.climb !== null);
      const result = { avg: null, est: false, circling: false, ok: false, why: 'nog te kort gezien' };
      if (span < MIN_SPAN_S || h.length < 6) return result;

      if (known.length >= h.length / 2) result.avg = mean(known.map(x => x.climb));
      else {  // climb hidden (stealth): slope of the height
        const p = h.filter(x => x.alt !== null);
        if (p.length < 6) { result.why = 'stijgen verborgen'; return result; }
        const mt = mean(p.map(x => x.t)), ma = mean(p.map(x => x.alt));
        result.avg = p.reduce((s, x) => s + (x.t - mt) * (x.alt - ma), 0) / p.reduce((s, x) => s + (x.t - mt) ** 2, 0);
        result.est = true;
      }
      result.circling = this.turned(h) >= CIRCLE_DEG;

      if (!result.circling) {
        // height gained by losing speed is a pull-up, not lift
        const v = h.filter(x => x.speed !== null);
        if (v.length >= 6) {
          const n = 3, a0 = v.slice(0, n), a1 = v.slice(-n);
          const v0 = mean(a0.map(x => x.speed)), v1 = mean(a1.map(x => x.speed));
          const dt = mean(a1.map(x => x.t)) - mean(a0.map(x => x.t));
          const energy = result.avg + (v1 * v1 - v0 * v0) / (2 * 9.81) / dt;
          result.why = result.avg - energy > 0.7 ? 'trekt op' : 'vliegt rechtdoor';
          result.avg = energy;
        } else result.why = 'vliegt rechtdoor';
        return result;
      }
      if (NO_THERMAL_TYPES.includes(a.type)) { result.why = 'motor of geen zwever'; return result; }
      if (this.onTow(a, t)) { result.why = 'sleepstart'; return result; }
      if (result.avg > this.maxClimb) { result.why = 'onwaarschijnlijk hoog'; return result; }
      if (result.avg < 0.3) { result.why = 'stijgt niet'; return result; }
      result.ok = true;
      result.why = 'thermiek';
      return result;
    }

    onTow(a, t) {
      if (a.east === null) return false;
      for (const b of this.targets.values()) {
        if (b.type === '2' && b.east !== null && t - b.t < 5 &&
            Math.hypot(a.north - b.north, a.east - b.east) < 150 && Math.abs(a.vert - b.vert) < 100) return true;
      }
      return false;
    }

    // Everything the screen needs, best climb first
    list(t) {
      const out = [];
      for (const [id, a] of this.targets) {
        if (t - a.t > FORGET_S) { this.targets.delete(id); continue; }
        if (t - a.t > HIDE_S) continue;
        const rel = this.relative(a, t);
        out.push({ id, a, rel, clock: rel === null ? null : clock(rel), age: t - a.t, c: this.climb(a, t) });
      }
      const good = out.filter(x => x.c.ok && x.age < 10).sort((x, y) => y.c.avg - x.c.avg);
      const now = good.find(x => x.id === this.bestId);
      // keep the current one unless another is clearly better, or it keeps jumping
      if (!now || good[0].c.avg > now.c.avg + 0.3) this.bestId = good.length ? good[0].id : null;
      const score = x => (x.id === this.bestId ? 1000 : 0) + (x.c.ok ? 100 : 0) + (x.c.avg === null ? -50 : x.c.avg);
      return out.sort((x, y) => score(y) - score(x) || x.a.dist - y.a.dist);
    }
  }

  // Made-up traffic for the demo and the tests
  class Sim {
    constructor() {
      this.gliders = [
        { id: 'DD1111', type: '1', n: 1200, e: -900, alt: 1150, climb: 2.8, r: 110, w: 15 },
        { id: 'DD2222', type: '1', n: -900, e: 1000, alt: 900, climb: 1.4, r: 120, w: -14 },
        { id: 'DD3333', type: '1', n: -2000, e: -500, alt: 1000, pull: true },
        { id: 'DD4444', type: '2', n: 2200, e: 1500, alt: 700, climb: 3.5, r: 250, w: 12 },
        { id: 'DD5555', type: '1', n: 2200, e: 1500, alt: 705, climb: 3.5, r: 250, w: 12, behind: 8 },
      ];
    }

    ownAt(t) {  // a wide circle to the right, around 0,0
      const a = rad(t * 1.2 - 90);
      return { n: 1200 * Math.sin(-a), e: 1200 * -Math.cos(a), track: null, alt: 1000 + 20 * Math.sin(t / 30) };
    }

    step(t) {
      const own = this.ownAt(t), next = this.ownAt(t + 1);
      const track = (deg(Math.atan2(next.e - own.e, next.n - own.n)) + 360) % 360;
      const speed = Math.hypot(next.n - own.n, next.e - own.e);
      const lat = 51 + own.n / 111320, lon = 5 + own.e / (111320 * Math.cos(rad(51)));
      const dm = (v, w) => String(Math.floor(v)).padStart(w, '0') + ((v % 1) * 60).toFixed(4).padStart(7, '0');
      const lines = [
        sentence(`GPRMC,120000.00,A,${dm(lat, 2)},N,${dm(lon, 3)},E,${(speed / 0.514444).toFixed(1)},${track.toFixed(1)},261226,,,A`),
        sentence(`PNANO,${own.alt.toFixed(1)},900.00,0.0,0.0,12.0,50,0`),
      ];
      let near = null;
      for (const g of this.gliders) {
        const p = this.at(g, t);
        const n = Math.round(p.n - own.n), e = Math.round(p.e - own.e), v = Math.round(p.alt - own.alt);
        lines.push(sentence(`PFLAA,0,${n},${e},${v},2,${g.id},${Math.round(p.track) % 360},,${Math.round(p.speed)},${p.climb.toFixed(1)},${g.type}`));
        const dist = Math.round(Math.hypot(n, e));
        if (!near || dist < near.dist) near = { dist, v, id: g.id, rel: Math.round(norm180(deg(Math.atan2(e, n)) - track)) };
      }
      lines.push(sentence(`PFLAU,${this.gliders.length},1,2,1,0,${near.rel},0,${near.v},${near.dist},${near.id}`));
      return lines;
    }

    at(g, t) {
      if (g.pull) {  // dives and pulls up along a straight line, no lift at all
        const s = t % 40;
        const speed = s < 20 ? 25 + s : 45 - (s - 20);
        const energy = 45 * 45 / 19.62;
        return { n: g.n, e: g.e + t * 5, alt: g.alt + energy - speed * speed / 19.62, track: 90, speed, climb: (s < 20 ? -1 : 1) * speed / 9.81 };
      }
      const a = (t - (g.behind || 0) / 4) * g.w;
      return {
        n: g.n + g.r * Math.cos(rad(a)), e: g.e + g.r * Math.sin(rad(a)),
        alt: g.alt + (t * g.climb) % 900, track: ((a + (g.w > 0 ? 90 : -90)) % 360 + 360) % 360,
        speed: Math.abs(rad(g.w) * g.r), climb: g.climb + 0.6 * Math.sin(t / 3),
      };
    }
  }

  return { Tracker, Sim, norm180, clock, checksum, sentence };
})();
