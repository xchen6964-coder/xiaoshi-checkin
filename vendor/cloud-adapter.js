/* 云端适配层：把 app.js 用惯的那套调用（database / storage / auth）转到 Supabase
 *
 * 为什么要有这一层：app.js 里有几百处 cloud.database.from(...) 这类调用，直接换 SDK
 * 要改几百行，风险极大。这里保持同样的形状，app.js 只需要改初始化那 3 行。
 *
 * 形状约定（与原来 WorkBuddy SDK 一致）：
 *   database.from(t).select(cols).eq(k,v).in(k,arr).gte(k,v).lte(k,v).order(k,{ascending}).limit(n)
 *   database.from(t).insert(obj) / .update(obj) / .delete()      -> 都返回 { data, error }
 *   database.rpc(name, params)                                    -> { data, error }
 *   storage.sharedPath(uid, p) / upload / download / remove / createSignedUrls
 *   auth.signInWithPassword / signUp / getSession / signOut / resetPasswordForEmail
 *   auth.verifyOtp (recovery only) / updateUser
 *
 * 注意：createSignedUrls 返回的 data 是 [{ path, signedUrl, error }]，与原来一致。
 */
(function () {
  if (!window.supabase || !window.supabase.createClient) {
    console.error('[adapter] supabase-js 没加载成功，请检查 vendor/supabase.js');
    return;
  }

  const BUCKET = 'shared';   // 照片与头像都放这个私有桶，靠 signed URL 访问

  function createClient(opts) {
    const cfg = opts || {};
    if (!cfg.url || !cfg.key) throw new Error('缺少 supabaseUrl / supabaseKey');

    /* 走同源反代时，平台 Edge 会动 Authorization 头（实测：同一次登录拿到的 JWT
       回传后连 Auth 自己都验不过签名）→ 改成用自定义头 x-sb-auth 携带，
       由 server.js 还原成 Authorization 再转给 Supabase。直连时这个包装等于没做事。 */
    const wrappedFetch = function (input, init) {
      try {
        const req = input instanceof Request ? input : new Request(input, init);
        const h = new Headers(req.headers);
        const auth = h.get('authorization');
        if (!auth) return fetch(req);
        h.delete('authorization');
        h.set('x-sb-auth', auth);
        return fetch(new Request(req, { headers: h }));
      } catch (e) {
        return fetch(input, init);
      }
    };

    const sb = window.supabase.createClient(cfg.url, cfg.key, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
      global: { fetch: wrappedFetch }
    });

    // cfg.url 形如 https://站点/sb 时，把 Supabase 返回的绝对地址改写成同源地址
    const proxyBase = /\/sb$/.test(String(cfg.url)) ? String(cfg.url) : '';
    const proxyOrigin = (function () {
      if (!proxyBase) return '';
      try { return new URL(proxyBase).origin; } catch (e) { return ''; }
    })();
    function rewrite(u) {
      if (!u || !proxyBase) return u;
      try {
        const x = new URL(u);
        if (proxyOrigin && x.origin === proxyOrigin) return u;   // 已经是本站
        return proxyBase + x.pathname + x.search;
      } catch (e) { return u; }
    }

    /* ---------------- database ---------------- */
    function from(table) {
      let op = 'select';
      let cols = '*';
      let payload = null;
      let returning = false;
      let limitN = null;
      const filters = [];
      const orders = [];

      const q = {
        select(c) { if (op === 'select') cols = (c || '*'); else returning = true; return q; },
        insert(obj) { op = 'insert'; payload = obj; return q; },
        update(obj) { op = 'update'; payload = obj; return q; },
        delete() { op = 'delete'; return q; },
        eq(k, v) { filters.push(['eq', k, v]); return q; },
        in(k, arr) { filters.push(['in', k, arr]); return q; },
        gte(k, v) { filters.push(['gte', k, v]); return q; },
        lte(k, v) { filters.push(['lte', k, v]); return q; },
        order(k, o) { orders.push([k, o || {}]); return q; },
        range(from, to) { filters.push(['range', from, to]); return q; },
        limit(n) { limitN = n; return q; },
        then(onOk, onErr) { return run().then(onOk, onErr); },
        catch(onErr) { return run().catch(onErr); }
      };

      async function run() {
        let b = sb.from(table);
        if (op === 'select') {
          b = b.select(cols);
        } else if (op === 'insert') {
          b = b.insert(payload);
          if (returning) b = b.select();
        } else if (op === 'update') {
          b = b.update(payload);
          if (returning) b = b.select();
        } else if (op === 'delete') {
          b = b.delete();
          if (returning) b = b.select();
        }
        for (const f of filters) {
          if (f[0] === 'eq') b = b.eq(f[1], f[2]);
          else if (f[0] === 'in') b = b.in(f[1], f[2]);
          else if (f[0] === 'gte') b = b.gte(f[1], f[2]);
          else if (f[0] === 'range') b = b.range(f[1], f[2]);
          else b = b.lte(f[1], f[2]);
        }
        for (const o of orders) b = b.order(o[0], o[1]);
        if (limitN != null) b = b.limit(limitN);

        const { data, error } = await b;
        return { data: data === undefined ? null : data, error: error || null };
      }

      return q;
    }

    /* 完整分页：按服务端实际返回的行数推进，直到空页。
       不能假定服务端每页上限等于请求的 pageSize；错误直接抛出，调用方不得导出半份结果。 */
    async function fetchAll(build, opts) {
      const o = opts || {};
      const pageSize = Math.max(1, Math.min(Number(o.pageSize) || 500, 1000));
      const maxPages = Math.max(1, Number(o.maxPages) || 10000);
      const rows = [];
      let from = 0;
      for (let page = 0; page < maxPages; page += 1) {
        const builder = build(from, from + pageSize - 1);
        if (!builder || typeof builder.range !== 'function') throw new Error('fetchAll_requires_range');
        const { data, error } = await builder.range(from, from + pageSize - 1);
        if (error) throw error;
        const chunk = data || [];
        if (!chunk.length) return rows;
        rows.push(...chunk);
        from += chunk.length;
      }
      throw new Error('pagination_limit_reached');
    }

    async function rpc(name, params) {
      const { data, error } = await sb.rpc(name, params || undefined);
      return { data: data === undefined ? null : data, error: error || null };
    }

    /* ---------------- storage ---------------- */
    // 统一前缀：shared/<账号>/... 变成 桶 shared 里的 <账号>/...
    function sharedPath(uid, p) {
      return String(uid) + '/' + String(p).replace(/^\/+/, '');
    }

    async function uploadTo(bucket, path, blob, o) {
      const opt = o || {};
      const { data, error } = await sb.storage.from(bucket).upload(path, blob, {
        contentType: opt.contentType || 'application/octet-stream',
        cacheControl: opt.cacheControl || '3600',
        upsert: opt.upsert === true
      });
      return { data, error: error || null };
    }

    async function downloadFrom(bucket, path) {
      const { data, error } = await sb.storage.from(bucket).download(path);
      if (error) throw error;
      return data;
    }

    async function removeFrom(bucket, paths) {
      const { data, error } = await sb.storage.from(bucket).remove(paths);
      return { data, error: error || null };
    }

    async function createSignedUrlsFrom(bucket, paths, ttl) {
      if (!paths || !paths.length) return { data: [], error: null };
      const { data, error } = await sb.storage.from(bucket).createSignedUrls(paths, ttl || 3600);
      return {
        data: (data || []).map((x) => Object.assign({}, x, { signedUrl: rewrite(x.signedUrl) })),
        error: error || null
      };
    }

    const storage = {
      sharedPath,
      uploadTo,
      downloadFrom,
      removeFrom,
      createSignedUrlsFrom,
      async upload(path, blob, o) { return uploadTo(BUCKET, path, blob, Object.assign({ upsert: true }, o || {})); },
      async download(path) { return downloadFrom(BUCKET, path); },
      async remove(paths) { return removeFrom(BUCKET, paths); },
      async createSignedUrls(paths, ttl) { return createSignedUrlsFrom(BUCKET, paths, ttl); }
    };

    /* ---------------- auth ---------------- */
    const auth = {
      async getSession() {
        const { data, error } = await sb.auth.getSession();
        return { data: data ? data.session : null, error: error || null };
      },
      async signUp(p) {
        const { data, error } = await sb.auth.signUp({ email: p.email, password: p.password });
        // data.session 为空 = 项目还开着「邮箱确认」，见 docs/21
        return { data: data ? data.session : null, error: error || null };
      },
      async signInWithPassword(p) {
        const { data, error } = await sb.auth.signInWithPassword({ email: p.email, password: p.password });
        return { data: data ? data.session : null, error: error || null };
      },
      async signOut() {
        return sb.auth.signOut();
      },
      async resetPasswordForEmail(email) {
        const { data, error } = await sb.auth.resetPasswordForEmail(email);
        return { data, error: error || null };
      },
      async verifyOtp(p) {
        const { data, error } = await sb.auth.verifyOtp({
          email: p.email,
          token: p.token,
          type: 'recovery'
        });
        return {
          data: data ? data.session : null,
          user: data ? data.user : null,
          error: error || null
        };
      },
      async updateUser(p) {
        const { data, error } = await sb.auth.updateUser(p || {});
        return { data: data ? data.user : null, error: error || null };
      }
    };

    return { database: { from, fetchAll, rpc }, storage, auth, raw: sb };
  }

  window.SupabaseAdapter = { createClient };
})();
