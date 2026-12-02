/* Только публичные модули PDF.js. Документы пользователя остаются в RecipeLibrary.
   Сохраняем проверенные байты до создания worker: первый просмотр тоже работает после перезапуска. */
window.RecipePDF = (() => {
  const directory = 'js/vendor/pdfjs-4.10.38/', cacheName = 'nik-recipes-pdf-v1';
  const files = {
    'pdf.min.js': '44ec6f011027ee77791386b66c14876a5fc29e20bf0433c07c6726fff7212b72',
    'pdf.worker.min.js': 'bd88805178a26c729db8c0107a5b630cb900ec070f4d8c7529a3e45530afd41d'
  };
  let loading;
  async function valid(response, expected) {
    if (!response?.ok) return null;
    const data = await response.arrayBuffer();
    const digest = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('') === expected ? data : null;
  }
  async function moduleData(name) {
    const url = new URL(directory + name, document.baseURI).href, hash = files[name];
    let cache;
    try { cache = await caches.open(cacheName); const saved = await valid(await cache.match(url), hash); if (saved) return saved; } catch (e) {}
    const fallback = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/legacy/build/' + name.replace(/\.js$/, '.mjs');
    for (const source of [url, fallback]) {
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 8000);
      try {
        const data = await valid(await fetch(source, { signal: controller.signal, cache: 'force-cache', credentials: 'omit' }), hash);
        if (!data) continue;
        try { if (cache) await cache.put(url, new Response(data.slice(0), { headers: { 'Content-Type': 'text/javascript' } })); } catch (e) {}
        return data;
      } catch (e) {} finally { clearTimeout(timer); }
    }
    throw new Error('recipe-pdf-unavailable');
  }
  async function initialize() {
    const main = await moduleData('pdf.min.js'), worker = await moduleData('pdf.worker.min.js');
    const mainUrl = URL.createObjectURL(new Blob([main], { type: 'text/javascript' }));
    const workerUrl = URL.createObjectURL(new Blob([worker], { type: 'text/javascript' }));
    try {
      const pdf = await import(mainUrl); pdf.GlobalWorkerOptions.workerSrc = workerUrl;
      return pdf;
    } catch (e) { URL.revokeObjectURL(workerUrl); throw e; }
    finally { URL.revokeObjectURL(mainUrl); }
  }
  return { load() { if (!loading) loading = initialize().catch(e => { loading = null; throw e; }); return loading; } };
})();
