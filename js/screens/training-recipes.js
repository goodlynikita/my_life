/* Встроенная библиотека: PDF.js загружается только при добавлении или открытии PDF. */
window.TrainingRecipes = (() => {
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const icon = name => '<i class="ti ti-' + name + '" aria-hidden="true"></i>';
  const bytes = n => n < 1024 * 1024 ? Math.max(1, Math.round(n / 1024)) + ' КБ' : (n / 1024 / 1024).toFixed(1).replace('.', ',') + ' МБ';
  let active, pdfPromise;
  function pdfLibrary() {
    if (!pdfPromise) pdfPromise = import('../vendor/pdfjs-4.10.38/pdf.min.js').then(async pdf => {
      pdf.GlobalWorkerOptions.workerSrc = new URL('js/vendor/pdfjs-4.10.38/pdf.worker.min.js', document.baseURI).href;
      /* Первое добавление может произойти до активации SW. Сохраняем оба модуля явно:
         просмотрщик и worker должны пережить закрытие страницы без сети. */
      try {
        const cache = await caches.open('nik-recipes-pdf-v1');
        for (const file of ['pdf.min.js', 'pdf.worker.min.js']) {
          const url = new URL('js/vendor/pdfjs-4.10.38/' + file, document.baseURI).href;
          if (!await cache.match(url)) { const response = await fetch(url, { cache: 'force-cache' }); if (response.ok) await cache.put(url, response); }
        }
      } catch (e) { /* Ограничение кеша не мешает просмотру с интернетом. */ }
      return pdf;
    }).catch(e => { pdfPromise = null; throw e; });
    return pdfPromise;
  }
  const message = e => e?.message === 'recipe-size' ? 'Файл должен быть не больше 10 МБ.' : e?.message === 'recipe-offline' ? 'Этот файл ещё не сохранён на устройстве. Открой его с интернетом.' : e?.message === 'recipe-auth' ? 'Войди в свой аккаунт, чтобы открыть рецепты.' : e?.name === 'QuotaExceededError' ? 'На устройстве не хватает места. Освободи память и попробуй ещё раз.' : e?.name === 'PasswordException' ? 'PDF защищён паролем. Добавь копию без пароля.' : 'Не удалось открыть файл. Попробуй ещё раз или скачай оригинал.';
  function thumbnail(canvas) { return canvas.toDataURL('image/webp', .72); }
  async function describe(file) {
    if (!file.size || file.size > RecipeLibrary.MAX_BYTES) throw new Error('recipe-size');
    const title = file.name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').slice(0, 120) || 'Рецепт';
    if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
      const header = new TextDecoder().decode(await file.slice(0, 1024).arrayBuffer());
      if (!header.includes('%PDF-')) throw new Error('recipe-file');
      const pdf = await pdfLibrary(), task = pdf.getDocument({ data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false });
      try {
        const doc = await task.promise, page = await doc.getPage(1), unit = page.getViewport({ scale: 1 });
        const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = Math.min(1000, Math.ceil(unit.height * 320 / unit.width));
        await page.render({ canvasContext: canvas.getContext('2d'), viewport: page.getViewport({ scale: Math.min(320 / unit.width, 1000 / unit.height) }) }).promise;
        return { title, type: 'pdf', mime: 'application/pdf', pages: doc.numPages, thumb: thumbnail(canvas) };
      } finally { await task.destroy(); }
    }
    if (file.type.startsWith('image/') && !/svg|xml/i.test(file.type)) {
      const url = URL.createObjectURL(file), img = new Image();
      try {
        img.src = url; await img.decode();
        const scale = Math.min(320 / img.naturalWidth, 420 / img.naturalHeight, 1), canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.naturalWidth * scale)); canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        return { title, type: 'image', mime: file.type, pages: 1, thumb: thumbnail(canvas) };
      } finally { URL.revokeObjectURL(url); }
    }
    throw new Error('recipe-format');
  }
  function unmount() {
    if (!active) return;
    active.dispose?.(); active.unsubscribe?.(); active.observer?.disconnect(); active.modal?.remove();
    window.removeEventListener('online', active.online); document.removeEventListener('visibilitychange', active.visible);
    active = null;
  }
  function render(mount) {
    unmount();
    if (!window.RecipeLibrary?.available()) { mount.innerHTML = ''; return; }
    const uid = FirebaseSync.currentUser().uid, s = { uid, mount, mode: 'library', items: [], query: '', status: '', busy: false, loaded: false };
    active = s;
    const alive = () => active === s && mount.isConnected && RecipeLibrary.available() && FirebaseSync.currentUser()?.uid === uid;
    mount.innerHTML = `<section class="recipes" aria-label="Рецепты">
      <div class="rc-head"><div><span class="rc-eyebrow">Личная библиотека</span><h2>Рецепты</h2><p class="rc-count">Загрузка…</p></div>
      <button type="button" class="rc-primary" data-add>${icon('plus')}<span>Добавить</span></button></div>
      <div class="rc-search"><label>${icon('search')}<input type="search" placeholder="Найти рецепт" aria-label="Найти рецепт" maxlength="120"></label></div>
      <p class="rc-status" role="status" aria-live="polite"></p><div class="rc-library"></div>
      <input class="rc-file-input" type="file" accept="application/pdf,image/jpeg,image/png,image/webp,image/gif,image/avif,image/heic,image/heif,.pdf,.jpg,.jpeg,.png,.webp,.gif,.avif,.heic,.heif" multiple hidden>
    </section>`;
    s.root = mount.querySelector('.recipes'); s.list = s.root.querySelector('.rc-library');
    const status = text => { if (alive()) { s.status = text; s.root.querySelector('.rc-status').textContent = text; } };
    function draw() {
      if (!alive() || s.mode !== 'library') return;
      const items = s.items.filter(r => r.title.toLocaleLowerCase('ru').includes(s.query.toLocaleLowerCase('ru')));
      s.root.querySelector('.rc-count').textContent = s.items.length ? 'Материалов: ' + s.items.length : 'PDF, изображения и свои записи';
      s.root.querySelector('.rc-search').hidden = !s.items.length;
      if (!s.loaded && !s.items.length) { s.list.innerHTML = '<div class="rc-loading">Загрузка библиотеки…</div>'; return; }
      if (!items.length) {
        s.list.innerHTML = s.query ? '<div class="rc-empty rc-empty-search">' + icon('search') + '<h3>Ничего не нашлось</h3><p>Попробуй другое название.</p></div>' : `<div class="rc-empty"><div class="rc-empty-icon">${icon('book-2')}</div><h3>Рецепты под рукой</h3><p>Сохраняй сборники PDF, фотографии блюд<br>и свои любимые рецепты.</p><div class="rc-empty-actions"><button type="button" class="rc-primary" data-files>${icon('upload')} Добавить файлы</button><button type="button" class="rc-secondary" data-write>${icon('pencil')} Написать рецепт</button></div><span class="rc-note">До 10 МБ на файл</span></div>`;
        s.list.querySelector('[data-files]')?.addEventListener('click', () => s.root.querySelector('.rc-file-input').click());
        s.list.querySelector('[data-write]')?.addEventListener('click', () => editor()); return;
      }
      s.list.innerHTML = `<div class="rc-grid">${items.map(r => `<button type="button" class="rc-card" data-open="${esc(r.id)}"><div class="rc-cover${r.type === 'text' ? ' rc-cover-text' : ''}">${r.thumb ? `<img src="${r.thumb}" alt="" loading="lazy">` : r.type === 'text' ? `<span class="rc-text-mark">${icon('notes')}</span><p>${esc(r.text?.slice(0, 180) || r.title)}</p>` : icon(r.type === 'pdf' ? 'file-type-pdf' : 'photo')}<span class="rc-type">${r.type === 'pdf' ? 'PDF · ' + r.pages + ' стр.' : r.type === 'text' ? 'Рецепт' : 'Фото'}</span></div><div class="rc-card-body"><h3>${esc(r.title)}</h3><span class="rc-card-meta">${r.pending ? icon('cloud-upload') + ' Ожидает синхронизации' : r.type === 'text' ? 'Своя запись' : bytes(r.size)}${!r.pending && r.offline ? '<span class="rc-offline" title="Доступно без интернета">' + icon('download') + '</span>' : ''}</span></div></button>`).join('')}</div>`;
      s.list.querySelectorAll('[data-open]').forEach(b => b.onclick = () => open(b.dataset.open));
    }
    async function local() { const items = await RecipeLibrary.list(uid); if (alive()) { s.items = items; draw(); } }
    let refreshing = false;
    async function refresh() {
      if (!alive() || refreshing) return; refreshing = true;
      try { await RecipeLibrary.refresh(uid); if (alive()) { s.loaded = true; await local(); if (!s.busy) status(''); } }
      catch (e) { if (alive() && !s.busy) status(navigator.onLine === false ? 'Без интернета. Сохранённые рецепты доступны.' : 'Облако пока недоступно. Изменения сохранены на устройстве.'); }
      finally { refreshing = false; if (alive()) { s.loaded = true; draw(); } }
    }
    s.unsubscribe = RecipeLibrary.subscribe(owner => { if (owner === uid) void local().catch(() => {}); });
    s.online = () => void refresh(); s.visible = () => { if (!document.hidden) void refresh(); };
    window.addEventListener('online', s.online); document.addEventListener('visibilitychange', s.visible);
    s.observer = new MutationObserver(() => { if (active === s && (!mount.isConnected || mount.dataset.tab !== 'recipes')) unmount(); });
    s.observer.observe(document.getElementById('app') || mount.parentElement, { childList: true, subtree: true });
    s.root.querySelector('input[type=search]').oninput = e => { s.query = e.target.value; draw(); };
    s.root.querySelector('[data-add]').onclick = () => chooser();
    const input = s.root.querySelector('.rc-file-input');
    input.onchange = async () => {
      const files = [...input.files]; input.value = ''; if (!files.length || s.busy) return;
      s.busy = true; s.root.querySelector('[data-add]').disabled = true;
      let added = 0; const errors = [];
      try {
        for (const file of files) {
          if (!alive()) break;
          status('Добавление ' + (added + errors.length + 1) + ' из ' + files.length + ': ' + file.name);
          try { const meta = await describe(file); if (!alive()) break; await RecipeLibrary.add(uid, meta, file.slice(0, file.size, meta.mime)); added++; }
          catch (e) { errors.push(file.name + ': ' + (e.message === 'recipe-format' ? 'выбери PDF или изображение.' : message(e))); }
        }
      } finally { if (alive()) { s.busy = false; s.loaded = true; s.root.querySelector('[data-add]').disabled = false; await local(); status(errors.length ? errors.join(' ') : 'Добавлено: ' + added + (navigator.onLine === false ? '. Загрузится в облако при подключении.' : '')); } }
    };
    function modal(html) {
      s.modal?.remove(); const overlay = document.createElement('div'); overlay.className = 'tr-modal-overlay rc-modal';
      overlay.innerHTML = '<div class="tr-modal" role="dialog" aria-modal="true" aria-label="Рецепт">' + html + '</div>';
      const close = () => { overlay.remove(); if (s.modal === overlay) s.modal = null; };
      overlay.addEventListener('click', e => { if (e.target === overlay) close(); });
      overlay.addEventListener('keydown', e => {
        if (e.key === 'Escape') { e.preventDefault(); close(); }
        if (e.key === 'Tab') { const focusable = [...overlay.querySelectorAll('button,input,textarea')].filter(e => !e.disabled); if (e.shiftKey && document.activeElement === focusable[0]) { e.preventDefault(); focusable.at(-1)?.focus(); } else if (!e.shiftKey && document.activeElement === focusable.at(-1)) { e.preventDefault(); focusable[0]?.focus(); } }
      });
      overlay.querySelector('[data-cancel]')?.addEventListener('click', close); document.body.appendChild(overlay); s.modal = overlay;
      overlay.querySelector('input,button')?.focus(); return { overlay, close };
    }
    function chooser() {
      const { overlay, close } = modal(`<h3 class="tr-modal-title">Добавить рецепт</h3><div class="rc-add-options"><button type="button" data-file>${icon('file-upload')}<span><b>PDF или изображения</b><small>Сборник, фото или скриншот</small></span>${icon('chevron-right')}</button><button type="button" data-text>${icon('notes')}<span><b>Свой рецепт</b><small>Ингредиенты и приготовление</small></span>${icon('chevron-right')}</button></div><button type="button" class="rc-secondary rc-wide" data-cancel>Отмена</button>`);
      overlay.querySelector('[data-file]').onclick = () => { close(); input.click(); };
      overlay.querySelector('[data-text]').onclick = () => { close(); editor(); };
    }
    function editor(item) {
      const text = !item || item.type === 'text';
      const { overlay, close } = modal(`<form class="rc-form"><h3 class="tr-modal-title">${item ? 'Редактировать' : 'Свой рецепт'}</h3><label>Название<input name="title" value="${esc(item?.title || '')}" maxlength="120" required placeholder="Например, смузи после тренировки"></label>${text ? `<label>Рецепт<textarea name="text" rows="10" maxlength="30000" required placeholder="Ингредиенты, количество и приготовление">${esc(item?.text || '')}</textarea></label>` : ''}<p class="rc-form-error" role="alert"></p><div class="tr-modal-actions"><button type="button" class="rc-secondary" data-cancel>Отмена</button><button type="submit" class="rc-primary">Сохранить</button></div></form>`);
      overlay.querySelector('form').onsubmit = async e => {
        e.preventDefault(); const form = e.currentTarget, title = form.elements.title.value.trim(), recipe = text ? form.elements.text.value.trim() : undefined;
        if (!title || (text && !recipe)) return;
        const button = form.querySelector('[type=submit]'); button.disabled = true;
        try { if (item) await RecipeLibrary.edit(uid, item.id, title, recipe); else await RecipeLibrary.add(uid, { title, type: 'text', text: recipe }); close(); s.loaded = true; await local(); if (item && s.mode === 'reader') await open(item.id); }
        catch (err) { form.querySelector('.rc-form-error').textContent = message(err); button.disabled = false; }
      };
    }
    async function back() {
      s.dispose?.(); s.dispose = null; s.mode = 'library'; s.root.querySelector('.rc-head').hidden = false;
      s.root.querySelector('.rc-search').hidden = !s.items.length; s.list.classList.remove('rc-reading'); await local(); window.scrollTo({ top: 0 });
    }
    async function open(id) {
      if (!alive()) return;
      await local(); const item = s.items.find(r => r.id === id); if (!item || !alive()) return;
      s.dispose?.(); s.mode = 'reader'; s.root.querySelector('.rc-head').hidden = true; s.root.querySelector('.rc-search').hidden = true; status(''); s.list.classList.add('rc-reading');
      s.list.innerHTML = `<div class="rc-reader-head"><button type="button" class="rc-secondary rc-back" data-back>${icon('arrow-left')} Рецепты</button><div class="rc-reader-actions"><button type="button" class="rc-icon" data-edit title="Редактировать" aria-label="Редактировать">${icon('pencil')}</button><button type="button" class="rc-icon" data-download title="Скачать оригинал" aria-label="Скачать оригинал">${icon('download')}</button><button type="button" class="rc-icon rc-danger" data-delete title="Удалить" aria-label="Удалить">${icon('trash')}</button></div></div><div class="rc-reader-title"><span class="rc-eyebrow">${item.type === 'pdf' ? 'PDF · ' + item.pages + ' стр. · ' + bytes(item.size) : item.type === 'image' ? 'Изображение · ' + bytes(item.size) : 'Своя запись'}</span><h2>${esc(item.title)}</h2></div><div class="rc-document" aria-busy="true"><div class="rc-loading">Открытие рецепта…</div></div>`;
      const body = s.list.querySelector('.rc-document'), aliveView = () => alive() && s.mode === 'reader' && body.isConnected;
      let doc, loading, observer, url, resize, position, cancelled = false;
      s.dispose = () => { cancelled = true; observer?.disconnect(); resize?.disconnect(); if (position) window.removeEventListener('scroll', position); if (loading) void loading.destroy().catch(() => {}); if (url) URL.revokeObjectURL(url); };
      s.list.querySelector('[data-back]').onclick = back;
      s.list.querySelector('[data-edit]').onclick = () => editor(s.items.find(r => r.id === id) || item);
      s.list.querySelector('[data-delete]').onclick = () => {
        const { overlay, close } = modal(`<h3 class="tr-modal-title">Удалить рецепт?</h3><p class="rc-confirm-title">${esc(item.title)}</p><div class="tr-modal-actions"><button type="button" class="rc-secondary" data-cancel>Отмена</button><button type="button" class="rc-primary rc-delete" data-confirm>Удалить</button></div><p class="rc-form-error" role="alert"></p>`);
        overlay.querySelector('[data-confirm]').onclick = async e => { e.currentTarget.disabled = true; try { await RecipeLibrary.remove(uid, id); close(); await back(); } catch (err) { overlay.querySelector('.rc-form-error').textContent = message(err); e.target.disabled = false; } };
      };
      s.list.querySelector('[data-download]').onclick = async e => {
        const button = e.currentTarget; button.disabled = true;
        try {
          const blob = item.type === 'text' ? new Blob([item.title + '\n\n' + item.text], { type: 'text/plain;charset=utf-8' }) : await RecipeLibrary.file(uid, id);
          if (!aliveView()) return;
          const link = document.createElement('a'), downloadUrl = URL.createObjectURL(blob);
          const ext = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'text/plain': 'txt' }[item.mime] || item.mime.split('/')[1];
          link.href = downloadUrl; link.download = item.title.replace(/[<>:"/\\|?*]/g, '_') + '.' + ext; document.body.appendChild(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(downloadUrl), 30000);
        } catch (err) { status(message(err)); } finally { button.disabled = false; }
      };
      window.scrollTo({ top: 0 });
      try {
        if (item.type === 'text') { body.innerHTML = '<article class="rc-text-recipe">' + esc(item.text).replace(/\n/g, '<br>') + '</article>'; return; }
        const blob = await RecipeLibrary.file(uid, id); if (!aliveView() || cancelled) return;
        if (item.type === 'image') {
          url = URL.createObjectURL(blob); body.innerHTML = `<div class="rc-image-wrap"><img class="rc-full-image" alt="${esc(item.title)}"></div>`; body.querySelector('img').src = url; return;
        }
        const pdf = await pdfLibrary(); if (!aliveView() || cancelled) return;
        loading = pdf.getDocument({ data: new Uint8Array(await blob.arrayBuffer()), isEvalSupported: false });
        doc = await loading.promise; if (!aliveView() || cancelled) return;
        const first = await doc.getPage(1), viewport = first.getViewport({ scale: 1 }), ratio = viewport.width / viewport.height;
        body.innerHTML = `<div class="rc-pdf-toolbar"><label>Страница <select aria-label="Перейти к странице">${Array.from({ length: doc.numPages }, (_, i) => `<option value="${i + 1}">${i + 1} из ${doc.numPages}</option>`).join('')}</select></label><span>${icon('arrows-maximize')} По ширине</span></div><div class="rc-pages">${Array.from({ length: doc.numPages }, (_, i) => `<figure class="rc-page" data-page="${i + 1}" style="--rc-ratio:${ratio}"><div class="rc-page-paper no-invert"><span class="rc-page-placeholder">${i + 1}</span></div><figcaption>Страница ${i + 1} из ${doc.numPages}</figcaption></figure>`).join('')}</div>`;
        const pages = [...body.querySelectorAll('.rc-page')], near = new Set(); let drawing = false;
        position = () => {
          const target = innerHeight * .45, current = [...near].find(figure => { const rect = figure.getBoundingClientRect(); return rect.top <= target && rect.bottom >= target; });
          if (current) body.querySelector('select').value = current.dataset.page;
        };
        window.addEventListener('scroll', position, { passive: true });
        async function pump() {
          if (drawing || cancelled || !aliveView()) return; drawing = true;
          try {
            for (;;) {
              const figure = [...near].find(el => !el.dataset.ready); if (!figure || cancelled || !aliveView()) break;
              figure.dataset.ready = 'loading';
              const page = await doc.getPage(+figure.dataset.page); if (cancelled || !aliveView()) break;
              const base = page.getViewport({ scale: 1 }), width = figure.clientWidth;
              const scale = Math.min((width * Math.min(devicePixelRatio || 1, 2)) / base.width, Math.sqrt(2500000 / (base.width * base.height)));
              const vp = page.getViewport({ scale }), canvas = document.createElement('canvas'); canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
              canvas.setAttribute('aria-label', 'Страница ' + figure.dataset.page); canvas.setAttribute('role', 'img');
              await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
              if (cancelled || !aliveView()) { canvas.width = canvas.height = 0; break; }
              figure.style.setProperty('--rc-ratio', base.width / base.height); figure.querySelector('.rc-page-paper').replaceChildren(canvas); figure.dataset.ready = 'yes'; page.cleanup();
            }
          } catch (err) { if (!cancelled && aliveView()) { status('Страница не загрузилась. Открой рецепт ещё раз или скачай оригинал.'); } }
          finally { drawing = false; }
        }
        observer = new IntersectionObserver(entries => {
          for (const entry of entries) {
            const figure = entry.target;
            if (entry.isIntersecting) near.add(figure);
            else { near.delete(figure); const canvas = figure.querySelector('canvas'); if (canvas) { canvas.width = canvas.height = 0; canvas.remove(); delete figure.dataset.ready; } }
          }
          position(); void pump();
        }, { rootMargin: '700px 0px' });
        pages.forEach(p => observer.observe(p));
        body.querySelector('select').onchange = e => pages[+e.target.value - 1]?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        let previousWidth = Math.round(body.clientWidth);
        resize = new ResizeObserver(() => { const width = Math.round(body.clientWidth); if (Math.abs(width - previousWidth) < 2) return; previousWidth = width; for (const figure of pages) if (figure.dataset.ready === 'yes') { figure.querySelector('canvas')?.remove(); delete figure.dataset.ready; } void pump(); });
        resize.observe(body);
      } catch (err) { if (aliveView() && !cancelled) body.innerHTML = `<div class="rc-empty rc-reader-error">${icon('file-alert')}<h3>Не удалось открыть</h3><p>${esc(message(err))}</p><button type="button" class="rc-secondary" data-retry>Попробовать ещё раз</button></div>`; body.querySelector('[data-retry]')?.addEventListener('click', () => open(id)); }
      finally { if (aliveView()) body.setAttribute('aria-busy', 'false'); }
    }
    void local().then(() => { if (alive()) { s.loaded = true; draw(); void refresh(); } }).catch(err => { if (alive()) { s.loaded = true; status(message(err)); draw(); } });
  }
  return { render, unmount };
})();
