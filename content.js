(function () {
  'use strict';

  const sessionPrefix = 'watch-session:';
  const sessionKey = sessionPrefix + crypto.randomUUID();
  const session = { courses: {} };
  const timersKey = 'course-timers';
  const dailyActualKey = 'course-daily-actual';
  const courseRangePrefix = 'course-range:';
  const courseResetPrefix = 'course-reset:';
  const initialTimer = { elapsedMs: 0, startedAt: null };
  const savedSessions = new Map();
  const courseRanges = new Map();
  const watchedVideos = new Map();
  const todayWatchedVideos = new Map();
  const pendingRanges = new Map();
  const requests = new Map();
  const playerEvents = [
    'playing',
    'timeupdate',
    'pause',
    'waiting',
    'ended',
    'seeking',
    'seeked',
    'ratechange',
    'loadstart',
    'emptied',
    'loadedmetadata',
  ];

  let lastUrl;
  let route;
  let playbackKey;
  let player;
  let playerSource;
  let previousMedia;
  let sample;
  let progressGesture;
  let renderedSelectionSignature = '';
  let collection;
  let collectionStatus = '';
  let originalSeconds = 0;
  let todayOriginalSeconds = 0;
  let todayCoverageDate = '';
  let latestPosition;
  let statsPeriod = 'all';
  let chartMode = false;
  let dailyActualDays = {};
  let dailyActualCourseKey = '';
  let dailyActualRequestedCourse = '';
  let dailyActualRequestedAt = 0;
  let dailyActualRequestedDate = '';
  let dailyActualLoading = false;
  let dailyActualRevision = 0;
  let dailyActualRequestVersion = 0;
  let timers = {};
  let timerReady = false;
  let timerPending = false;
  let timerError = false;
  let dirty = false;
  let saving = false;
  let readError = false;
  let writeError = false;
  let panel;

  function beijingDateKey(timestamp = Date.now()) {
    const date = new Date(timestamp + 8 * 60 * 60 * 1000);
    const month = String(date.getUTCMonth() + 1).padStart(2, '0');
    const day = String(date.getUTCDate()).padStart(2, '0');
    return `${date.getUTCFullYear()}-${month}-${day}`;
  }

  function nextBeijingDay(timestamp) {
    const date = new Date(timestamp + 8 * 60 * 60 * 1000);
    return (
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1) -
    8 * 60 * 60 * 1000
  );
  }

  function positiveInteger(value) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number > 0 ? number : null;
  }

  function videoId(value) {
    const match = typeof value === 'string' && value.match(/^(BV[\da-z]{10}|av(\d+))$/i);
    if (!match) return null;
    return match[2] ? `av${match[2]}` : 'BV' + match[1].slice(2);
  }

  function readRoute(href) {
    const url = new URL(href);
    const { pathname, searchParams } = url;
    const part = positiveInteger(searchParams.get('p')) ?? 1;

    if (url.hostname === 'space.bilibili.com') {
      const list = pathname.match(/^\/(\d+)\/lists\/(\d+)\/?$/);
      const legacy = pathname.match(/^\/(\d+)\/channel\/collectiondetail\/?$/);
      const mid = list?.[1] ?? legacy?.[1];
      const seasonId = positiveInteger(list?.[2] ?? searchParams.get('sid'));

      if (!mid || !seasonId || searchParams.get('type') === 'series') return null;
      return { id: `space:${mid}:${seasonId}`, mid, seasonId };
    }

    const video = pathname.match(/^\/video\/([^/]+)/);
    const id = videoId(video?.[1]);
    if (id) return { id: `${id}:${part}`, video: id, part };

    const pgc = pathname.match(/^\/bangumi\/play\/(ep|ss)(\d+)\/?$/);
    if (pgc) return { id: pgc[1] + pgc[2], pgc: pgc[1], pgcId: Number(pgc[2]) };

    const playlist = pathname.match(/^\/(?:list|medialist\/play)\/(\d+)\/?$/);
    const seasonId = positiveInteger(searchParams.get('business_id'));
    if (!playlist || !seasonId || searchParams.get('business') !== 'space_season') return null;

    const oid = searchParams.get('oid');
    const playingVideo =
      videoId(searchParams.get('bvid')) ?? videoId(oid) ?? (positiveInteger(oid) ? `av${oid}` : null);

    return {
      id: `playlist:${playlist[1]}:${seasonId}:${playingVideo}:${part}`,
      mid: playlist[1],
      seasonId,
      video: playingVideo,
      part,
    };
  }

  function requestData(path, params) {
    const url = new URL(path, 'https://api.bilibili.com');
    url.search = new URLSearchParams(params).toString();
    const key = url.href;
    if (requests.has(key)) return requests.get(key);

    const request = fetch(key, {
      credentials: 'include',
      signal: AbortSignal.timeout(10000),
    }).then(async (response) => {
      if (!response.ok) throw new Error('无法读取 B 站视频信息');
      const body = await response.json();
      if (body?.code !== 0) throw new Error('B 站视频信息暂不可用');
      return body.data ?? body.result;
    });

    const cached = request.catch((error) => {
      requests.delete(key);
      throw error;
    });
    requests.set(key, cached);
    return cached;
  }

  function getVideo(video, embedded) {
    const matches = embedded && (embedded.bvid === video || `av${embedded.aid}` === video);
    if (matches && (embedded.ugc_season || embedded.pages?.length > 1)) return Promise.resolve(embedded);

    const params = video.startsWith('BV') ? { bvid: video } : { aid: video.slice(2) };
    return requestData('/x/web-interface/view', params).catch((error) => {
      if (matches) return embedded;
      throw error;
    });
  }

  function contentKey(video, part) {
    return `${video}:p${part}`;
  }

  function buildCollection(key, entries) {
    if (
      !entries.length ||
      entries.some(([partKey, seconds]) => !partKey || !Number.isFinite(seconds) || seconds <= 0)
    ) {
      throw new Error('合集缺少完整的分集时长');
    }

    const uniqueEntries = new Map();
    for (const [partKey, duration, title] of entries) {
      if (!uniqueEntries.has(partKey)) uniqueEntries.set(partKey, { duration, title });
    }

    const episodes = [...uniqueEntries].map(([partKey, entry], index) => ({
      key: partKey,
      duration: entry.duration,
      title: entry.title || `第${index + 1}集`,
    }));
    return { key, episodes, parts: new Map(), total: 0 };
  }

  function videoParts(video) {
    return video.pages.map((page, index) => [
      contentKey(video.bvid, positiveInteger(page.page) ?? index + 1),
      Number(page.duration),
      page.part,
    ]);
  }

  function rangeStorageKey(courseKey) {
    return courseRangePrefix + encodeURIComponent(courseKey);
  }

  function applyCourseRange() {
    if (!collection?.episodes?.length) return;

    const { episodes } = collection;
    const saved = courseRanges.get(collection.key);
    let startIndex = episodes.findIndex((episode) => episode.key === saved?.startKey);
    let endIndex = episodes.findIndex((episode) => episode.key === saved?.endKey);

    if (startIndex < 0) startIndex = 0;
    if (endIndex < 0) endIndex = episodes.length - 1;
    if (startIndex > endIndex) endIndex = startIndex;

    const selectedEpisodes = episodes.slice(startIndex, endIndex + 1);
    const parts = new Map();
    let total = 0;
    for (let index = 0; index < selectedEpisodes.length; index += 1) {
      const episode = selectedEpisodes[index];
      parts.set(episode.key, {
        offset: total,
        duration: episode.duration,
        index: startIndex + index,
      });
      total += episode.duration;
    }

    collection.startIndex = startIndex;
    collection.endIndex = endIndex;
    collection.parts = parts;
    collection.total = total;
  }

  function saveCourseRange(startIndex, endIndex) {
    if (!collection?.episodes?.length) return;

    const startKey = collection.episodes[startIndex].key;
    const endKey = collection.episodes[endIndex].key;
    const range = { startKey, endKey };
    courseRanges.set(collection.key, range);
    renderedSelectionSignature = '';
    applyCourseRange();
    rebuildWatchCoverage();
    renderSelection();
    render();

    chrome.storage.local.set({ [rangeStorageKey(collection.key)]: range }).catch(() => {
      writeError = true;
      render();
    });
  }

  async function seasonCollection(season) {
    const id = positiveInteger(season.id);
    if (!id) throw new Error('无法识别合集编号');
    const episodes = (season.sections ?? []).flatMap((section) => section.episodes ?? []);
    const groups = await Promise.all(
      episodes.map(async (episode) => {
        const bvid = videoId(episode.bvid ?? episode.arc?.bvid);
        if (!bvid?.startsWith('BV')) throw new Error('合集缺少作品编号');

        const part = positiveInteger(episode.page?.page) ?? 1;
        const seconds = Number(episode.page?.duration);
        const archiveDuration = Number(episode.arc?.duration);
        // 合集项有时只列出第一 P，详情里的 pages 才包含整个视频。
        if (!Number.isFinite(seconds) || seconds <= 0 || part > 1 || archiveDuration > seconds) {
          const video = await getVideo(bvid);
          return videoParts(video);
        }
        return [[contentKey(bvid, part), seconds]];
      }),
    );
    return buildCollection(`ugc:${id}`, groups.flat());
  }

  async function getCreatorCollection(current, video) {
    if (!current.seasonId) {
      if (video?.ugc_season) return seasonCollection(video.ugc_season);
      const id = videoId(video?.bvid);
      if (!id) throw new Error('无法识别视频编号');

      const key = `video:${id}`;
      if (video.pages?.length) return buildCollection(key, videoParts(video));

      const total = Number(video.duration);
      return { key, total: total > 0 && Number.isFinite(total) ? total : null };
    }

    if (Number(video?.ugc_season?.id) === current.seasonId) {
      return seasonCollection(video.ugc_season);
    }

    // 空间合集接口会分页，通过首个作品的详情读取全部分集。
    const list = await requestData('/x/polymer/web-space/seasons_archives_list', {
      mid: current.mid,
      season_id: current.seasonId,
      sort_reverse: 'false',
      page_size: 30,
      page_num: 1,
    });
    const bvid = videoId(list?.archives?.[0]?.bvid);
    if (!bvid) throw new Error('合集暂无可读取的作品');

    const details = await getVideo(bvid);
    if (Number(details?.ugc_season?.id) !== current.seasonId) {
      throw new Error('作品详情未返回此合集');
    }
    return seasonCollection(details.ugc_season);
  }

  async function loadCollection(current, embeddedVideo, knownCollection, routeKey) {
    try {
      let result;
      let video = null;

      if (current.pgc) {
        const params = current.pgc === 'ep' ? { ep_id: current.pgcId } : { season_id: current.pgcId };
        const season = await requestData('/pgc/view/web/season', params);
        const seasonId = positiveInteger(season?.season_id);
        if (!seasonId) throw new Error('无法识别番剧编号');

        result = buildCollection(
          `pgc:${seasonId}`,
          (season.episodes ?? []).map((episode) => {
            const id = positiveInteger(episode.id);
            return [
              id ? `ep${id}` : null,
              Number(episode.duration) / 1000,
              episode.show_title || episode.long_title || episode.title,
            ];
          }),
        );
      } else {
        video = current.video
          ? await getVideo(current.video, embeddedVideo).catch((error) => {
              if (!current.seasonId) throw error;
              return null;
            })
          : null;

        if (route === current && video?.bvid && current.video?.startsWith('av')) {
          setPlaybackKey(contentKey(video.bvid, current.part));
        }
        result = await getCreatorCollection(current, video);
      }

      if (route !== current) return;
      const resolvedKey =
        routeKey ?? (video?.bvid ? contentKey(video.bvid, current.part) : null);
      const expectedSeasonId = positiveInteger(current.seasonId ?? video?.ugc_season?.id);
      const knownCollectionMatches = knownCollection?.episodes?.some(
        (episode) => episode.key === resolvedKey,
      );
      const knownCollectionIsExpectedSeason =
        !expectedSeasonId || knownCollection?.key === `ugc:${expectedSeasonId}`;
      // B 站切换分集时可能暂时不返回合集信息，沿用已确认包含当前分集的合集。
      if (knownCollectionMatches && knownCollectionIsExpectedSeason) result = knownCollection;
      collection = result;
      collectionStatus = '';
      applyCourseRange();
      rebuildWatchCoverage();
      renderSelection();
      for (const [key, byDate] of pendingRanges) {
        for (const [date, ranges] of byDate) {
          for (const [start, end] of ranges) recordPlayback(key, start, end, date);
        }
      }
      pendingRanges.clear();
      if (player && !player.paused) recordPosition();
    } catch {
      if (route !== current) return;
      collectionStatus = '暂时无法读取合集信息';
    }

    render();
  }

  function setPlaybackKey(key) {
    if (playbackKey === key) return;

    if (playbackKey && player) {
      previousMedia = { player, source: playerSource };
    }
    playbackKey = key;
    sample = null;
    progressGesture = null;
  }

  function readPageContext() {
    let snapshot;
    const request = 'bilibili-watch-timer:read-context';
    const reply = 'bilibili-watch-timer:page-context';

    function receive(event) {
      if (typeof event.detail !== 'string') return;
      try {
        snapshot = JSON.parse(event.detail);
      } catch {
        // 页面状态不可用时继续通过 B 站接口读取。
      }
    }

    document.addEventListener(reply, receive, { once: true });
    document.dispatchEvent(new Event(request));
    document.removeEventListener(reply, receive);
    return snapshot;
  }

  function syncRoute() {
    if (lastUrl === location.href) return;
    lastUrl = location.href;

    const current = readRoute(lastUrl);
    if (current?.id === route?.id) return;
    const previousCollection = collection;
    route = current;
    collectionStatus = '';
    pendingRanges.clear();

    const context = current?.video || current?.pgc === 'ss' ? readPageContext() : undefined;
    const contextVideo = videoId(context?.video?.bvid);
    const contextMatchesRoute = current?.video?.startsWith('BV')
      ? contextVideo === current.video
      : current?.video?.startsWith('av') && `av${positiveInteger(context?.video?.aid)}` === current.video;
    let key = null;
    if (current?.video?.startsWith('BV')) key = contentKey(current.video, current.part);
    else if (current?.video?.startsWith('av') && contextMatchesRoute && contextVideo) {
      key = contentKey(contextVideo, current.part);
    }
    if (current?.pgc === 'ep') key = current.id;
    if (current?.pgc === 'ss') {
      const seasonId = positiveInteger(context?.seasonId);
      const episodeId = positiveInteger(context?.episodeId);
      if (seasonId === current.pgcId && episodeId) key = `ep${episodeId}`;
    }

    const contextSeasonId = contextMatchesRoute ? context?.video?.ugc_season?.id : null;
    const expectedSeasonId = positiveInteger(current?.seasonId ?? contextSeasonId);
    const candidateMatches = previousCollection?.episodes?.some((episode) => episode.key === key);
    const candidateIsExpectedSeason =
      !expectedSeasonId || previousCollection?.key === `ugc:${expectedSeasonId}`;
    collection = candidateMatches && candidateIsExpectedSeason ? previousCollection : null;
    if (collection) applyCourseRange();
    else rebuildWatchCoverage();
    setPlaybackKey(key);

    if (current) {
      if (!panel) panel = createPanel();
      if (current.seasonId || current.pgc) collectionStatus = '正在读取合集…';
      void loadCollection(current, context?.video, previousCollection, key);
    }
    render();
  }

  // 合并同一分集的播放区间，返回这次新增的覆盖时长。
  function mergeWatchRange(ranges, start, end) {
    let first = ranges.findIndex((range) => range[1] >= start);
    if (first === -1) first = ranges.length;

    const existing = ranges[first];
    if (existing && existing[0] <= start && existing[1] >= end) return 0;

    let last = first;
    let overlap = 0;
    while (last < ranges.length && ranges[last][0] <= end) {
      const [rangeStart, rangeEnd] = ranges[last];
      start = Math.min(start, rangeStart);
      end = Math.max(end, rangeEnd);
      overlap += rangeEnd - rangeStart;
      last += 1;
    }
    ranges.splice(first, last - first, [start, end]);
    return Math.max(0, end - start - overlap);
  }

  function addWatchedRange(key, start, end) {
    let ranges = watchedVideos.get(key);
    if (!ranges) {
      ranges = [];
      watchedVideos.set(key, ranges);
    }

    const added = mergeWatchRange(ranges, start, end);
    originalSeconds += added;
    return added > 0;
  }

  function addTodayWatchedRange(key, start, end) {
    let ranges = todayWatchedVideos.get(key);
    if (!ranges) {
      ranges = [];
      todayWatchedVideos.set(key, ranges);
    }
    todayOriginalSeconds += mergeWatchRange(ranges, start, end);
  }

  function recordPlayback(key, start, end, dateKey = beijingDateKey()) {
    // 首次打开视频时，等合集归属查到后再保存已经播放的区间。
    if (!collection) {
      let byDate = pendingRanges.get(key);
      if (!byDate) {
        byDate = new Map();
        pendingRanges.set(key, byDate);
      }
      let ranges = byDate.get(dateKey);
      if (!ranges) {
        ranges = [];
        byDate.set(dateKey, ranges);
      }
      mergeWatchRange(ranges, start, end);
      return;
    }

    if (todayCoverageDate !== beijingDateKey()) rebuildWatchCoverage();
    const added = addWatchedRange(key, start, end);
    const courseRecord = getCourseRecord();
    const videos = (courseRecord.videos ??= {});
    const ranges = (videos[key] ??= []);
    mergeWatchRange(ranges, start, end);

    const dailyVideos = (courseRecord.dailyVideos ??= {});
    const dailyRanges = (dailyVideos[dateKey] ??= {});
    const rangesForDate = (dailyRanges[key] ??= []);
    const dailyAdded = mergeWatchRange(rangesForDate, start, end);
    if (dateKey === todayCoverageDate) addTodayWatchedRange(key, start, end);
    if (added > 0 || dailyAdded > 0) dirty = true;
  }

  function recordPlaybackAcrossDays(key, start, end, startedAt, endedAt) {
    if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt <= startedAt) {
      recordPlayback(key, start, end);
      return;
    }

    let cursor = startedAt;
    let mediaStart = start;
    while (cursor < endedAt) {
      const segmentEnd = Math.min(endedAt, nextBeijingDay(cursor));
      const ratio = (segmentEnd - startedAt) / (endedAt - startedAt);
      const mediaEnd = segmentEnd === endedAt ? end : start + (end - start) * ratio;
      recordPlayback(key, mediaStart, mediaEnd, beijingDateKey(cursor));
      cursor = segmentEnd;
      mediaStart = mediaEnd;
    }
  }

  function getCourseRecord() {
    return (session.courses[collection.key] ??= { videos: {} });
  }

  function getCurrentPlayer() {
    if (!playbackKey || !player) return null;
    const source = player.currentSrc || player.src || '';
    return previousMedia?.player === player && previousMedia.source === source ? null : player;
  }

  function recordPosition(allowZero = false) {
    const activePlayer = getCurrentPlayer();
    if (!collection || !activePlayer || activePlayer.seeking) return;

    const seconds = activePlayer.currentTime;
    if (!Number.isFinite(seconds) || seconds < 0 || (!allowZero && seconds === 0)) return;

    const record = getCourseRecord();
    if (record.position?.key === playbackKey && record.position.seconds === seconds) return;

    // 合集目录页没有播放器，展示这门课最近一次记录的播放位置。
    const position = { key: playbackKey, seconds, updatedAt: Date.now() };
    record.position = position;
    latestPosition = position;
    dirty = true;
  }

  function onProgressPointerDown(event) {
    const target = event.target;
    if (
      event.button !== 0 ||
      !(target instanceof Element) ||
      !target.closest('.bpx-player-progress-wrap, .squirtle-progress-wrap')
    )
      return;

    syncRoute();
    syncPlayer();
    const activePlayer = getCurrentPlayer();
    if (!activePlayer || !Number.isFinite(activePlayer.currentTime)) return;

    samplePlayback();
    progressGesture = {
      pointerId: event.pointerId,
      player: activePlayer,
      source: playerSource,
      key: playbackKey,
      start: activePlayer.currentTime,
      end: null,
      released: false,
    };
  }

  function commitProgressSeek(gesture) {
    if (progressGesture !== gesture || gesture.player.seeking) return;
    progressGesture = null;

    if (
      getCurrentPlayer() !== gesture.player ||
      (player.currentSrc || player.src || '') !== gesture.source ||
      gesture.key !== playbackKey ||
      !Number.isFinite(gesture.end) ||
      gesture.end <= gesture.start
    )
      return;

    recordPlayback(playbackKey, gesture.start, gesture.end);
    void saveSession();
    render();
  }

  function onProgressPointerUp(event) {
    const gesture = progressGesture;
    if (gesture?.pointerId !== event.pointerId) return;

    gesture.released = true;
    // 进度条可能在鼠标松开后才发起跳转，等播放器完成定位再计入。
    setTimeout(() => commitProgressSeek(gesture), 350);
  }

  function onProgressPointerCancel(event) {
    if (progressGesture?.pointerId === event.pointerId) progressGesture = null;
  }

  function samplePlayback(ending = false) {
    if (!playbackKey || !player) return;

    const source = player.currentSrc || player.src || '';
    if (playerSource !== source) {
      playerSource = source;
      sample = null;
      progressGesture = null;
    }

    if (previousMedia?.player === player && previousMedia.source === source) return;
    previousMedia = null;

    const { currentTime: position, playbackRate: rate } = player;
    if (player.seeking || !Number.isFinite(position) || !Number.isFinite(rate) || rate <= 0) {
      sample = null;
      return;
    }

    const now = performance.now();
    const last = sample;
    const paused = player.paused || player.ended;
    const wallTime = Date.now();
    sample = ending || paused ? null : { position, now, rate, wallTime };

    if (!last) return;
    const original = position - last.position;
    const elapsed = (now - last.now) / 1000;

    // 播放采样只记录自然推进的区间，进度条跳转在定位完成后处理。
    if (original <= 0 || elapsed <= 0 || original > elapsed * last.rate + 0.2) return;

    recordPlaybackAcrossDays(playbackKey, last.position, position, last.wallTime, wallTime);
  }

  function onPlayerEvent(event) {
    syncRoute();
    if (event.currentTarget !== player || !playbackKey) return;

    switch (event.type) {
      case 'emptied':
      case 'loadstart':
      case 'loadedmetadata':
        previousMedia = null;
        sample = null;
        progressGesture = null;
        break;
      case 'seeking':
        sample = null;
        break;
      case 'pause':
      case 'waiting':
      case 'ended':
        samplePlayback(true);
        break;
      default:
        samplePlayback();
    }

    if (event.type === 'timeupdate' || event.type === 'seeked' || event.type === 'ended') {
      recordPosition(event.type === 'seeked');
    }
    if (event.type === 'seeked' && progressGesture) {
      progressGesture.end = player.currentTime;
      if (progressGesture.released) commitProgressSeek(progressGesture);
    }
    if (event.type === 'pause' || event.type === 'ended') {
      void saveSession();
      render();
    }
  }

  function syncPlayer() {
    const candidates = playbackKey
      ? document.querySelectorAll(
          ':is(#bilibili-player, #bofqi, .bpx-player-video-wrap, .bpx-player-video-area) :is(video, bwp-video)',
        )
      : [];
    const next = [...candidates].find(
      (node) => Number.isFinite(node.currentTime) && typeof node.paused === 'boolean',
    );
    if (next === player) return;

    for (const event of playerEvents) {
      player?.removeEventListener(event, onPlayerEvent);
      next?.addEventListener(event, onPlayerEvent);
    }
    player = next;
    playerSource = player?.currentSrc || player?.src || '';
    sample = null;
    progressGesture = null;
    samplePlayback();
  }

  function updateSavedSession(key, saved) {
    if (saved) {
      savedSessions.set(key, saved);
    } else {
      savedSessions.delete(key);
    }
  }

  function clearCoursePlayback(courseKey, videoKeys) {
    if (collection?.key === courseKey) {
      dailyActualRequestVersion += 1;
      dailyActualDays = {};
      dailyActualCourseKey = '';
      dailyActualRequestedCourse = '';
      dailyActualRequestedAt = 0;
      dailyActualRequestedDate = '';
      dailyActualRevision += 1;
    }
    const currentCourse = session.courses[courseKey];
    if (currentCourse) {
      delete currentCourse.videos;
      delete currentCourse.dailyVideos;
    }

    const keys = new Set(videoKeys);
    for (const record of savedSessions.values()) {
      const courseData = record.courses?.[courseKey];
      if (courseData) {
        delete courseData.videos;
        delete courseData.dailyVideos;
      }
      if (record.videos) {
        for (const videoKey of keys) delete record.videos[videoKey];
      }
    }
    rebuildWatchCoverage();
  }

  function rebuildWatchCoverage() {
    watchedVideos.clear();
    todayWatchedVideos.clear();
    originalSeconds = 0;
    todayOriginalSeconds = 0;
    todayCoverageDate = beijingDateKey();
    latestPosition = undefined;
    if (!collection) return;

    for (const record of [...savedSessions.values(), session]) {
      const courseRecord = record.courses?.[collection.key];
      const position = courseRecord?.position;
      if (position && (!latestPosition || position.updatedAt >= latestPosition.updatedAt)) {
        latestPosition = position;
      }
      const todayRanges = courseRecord?.dailyVideos?.[todayCoverageDate];
      if (todayRanges) {
        for (const [key, ranges] of Object.entries(todayRanges)) {
          if (!Array.isArray(ranges)) continue;
          for (const range of ranges) {
            if (!Array.isArray(range)) continue;
            const [start, end] = range;
            if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start) {
              addTodayWatchedRange(key, start, end);
            }
          }
        }
      }

      const videos = courseRecord?.videos ?? record.videos;
      if (!videos) continue;

      for (const [key, ranges] of Object.entries(videos)) {
        if (!record.courses && !collection.parts?.has(key)) continue;
        if (!Array.isArray(ranges)) continue;
        for (const range of ranges) {
          if (!Array.isArray(range)) continue;
          const [start, end] = range;
          if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start) {
            addWatchedRange(key, start, end);
          }
        }
      }
    }
  }

  function isOtherSession(key) {
    return key !== sessionKey && key.startsWith(sessionPrefix);
  }

  async function connectStorage() {
    // 先监听变更，避免初始快照覆盖其他标签页刚保存的进度。
    let changedDuringLoad = new Set();
    chrome.storage.local.onChanged.addListener((changes) => {
      let coverageChanged = false;
      for (const [key, { newValue }] of Object.entries(changes)) {
        if (key === timersKey) {
          changedDuringLoad?.add(key);
          timers = newValue ?? {};
          dailyActualRequestedAt = 0;
        } else if (key === dailyActualKey) {
          dailyActualRequestedAt = 0;
        } else if (key.startsWith(courseResetPrefix)) {
          changedDuringLoad?.add(sessionKey);
          const courseKey = decodeURIComponent(key.slice(courseResetPrefix.length));
          const videoKeys =
            collection?.key === courseKey
              ? (collection.episodes?.map((episode) => episode.key) ?? [])
              : [];
          clearCoursePlayback(courseKey, videoKeys);
          dirty = true;
          coverageChanged = true;
        } else if (key.startsWith(courseRangePrefix)) {
          changedDuringLoad?.add(key);
          const courseKey = decodeURIComponent(key.slice(courseRangePrefix.length));
          if (newValue) courseRanges.set(courseKey, newValue);
          else courseRanges.delete(courseKey);
          if (collection?.key === courseKey) {
            applyCourseRange();
            rebuildWatchCoverage();
            renderSelection();
          }
        } else if (isOtherSession(key)) {
          changedDuringLoad?.add(key);
          updateSavedSession(key, newValue);
          coverageChanged = true;
        }
      }
      if (coverageChanged) rebuildWatchCoverage();
      render();
    });

    try {
      const records = await chrome.storage.local.get(null);
      if (!changedDuringLoad.has(timersKey)) timers = records[timersKey] ?? {};
      for (const [key, range] of Object.entries(records)) {
        if (key.startsWith(courseRangePrefix) && !changedDuringLoad.has(key)) {
          courseRanges.set(decodeURIComponent(key.slice(courseRangePrefix.length)), range);
        }
      }
      if (collection?.episodes?.length) {
        applyCourseRange();
        renderSelection();
      }
      timerReady = true;
      for (const [key, saved] of Object.entries(records)) {
        if (isOtherSession(key) && !changedDuringLoad.has(key)) updateSavedSession(key, saved);
      }
    } catch {
      readError = true;
    } finally {
      changedDuringLoad = null;
      rebuildWatchCoverage();
      render();
    }
  }

  async function saveSession() {
    if (!dirty || saving) return;

    saving = true;
    dirty = false;
    try {
      await chrome.storage.local.set({ [sessionKey]: session });
      writeError = false;
    } catch {
      dirty = true;
      writeError = true;
    } finally {
      saving = false;
      render();
    }
  }

  function formatDuration(seconds) {
    const total = Math.floor(seconds);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor(total / 60) % 60;
    const rest = String(total % 60).padStart(2, '0');
    if (hours) return `${hours}:${String(minutes).padStart(2, '0')}:${rest}`;
    return `${minutes}:${rest}`;
  }

  function formatEstimate(seconds) {
    const minutes = Math.floor(seconds / 60);
    const hours = String(Math.floor(minutes / 60)).padStart(2, '0');
    return `${hours}:${String(minutes % 60).padStart(2, '0')}`;
  }

  function refreshDailyActual() {
    if (!collection || dailyActualLoading) return;

    const now = Date.now();
    const courseKey = collection.key;
    const today = beijingDateKey(now);
    if (
      dailyActualRequestedCourse === courseKey &&
      dailyActualRequestedDate === today &&
      now - dailyActualRequestedAt < 10000
    ) {
      return;
    }

    dailyActualLoading = true;
    dailyActualRequestedCourse = courseKey;
    dailyActualRequestedAt = now;
    dailyActualRequestedDate = today;
    const requestVersion = dailyActualRequestVersion;
    chrome.runtime
      .sendMessage({ type: 'get-course-daily-actual', course: courseKey })
      .then((result) => {
        if (
          !result?.ok ||
          collection?.key !== courseKey ||
          requestVersion !== dailyActualRequestVersion
        ) {
          return;
        }
        dailyActualDays = result.days ?? {};
        dailyActualCourseKey = courseKey;
        dailyActualRevision += 1;
      })
      .catch(() => {})
      .finally(() => {
        dailyActualLoading = false;
        render();
      });
  }

  function dateNumber(dateKey) {
    const match = dateKey.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return NaN;
    return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / 86400000;
  }

  function dateKeyAtOffset(dateKey, offset) {
    const day = dateNumber(dateKey);
    if (!Number.isFinite(day)) return dateKey;
    const date = new Date((day + offset) * 86400000);
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(
      date.getUTCDate(),
    ).padStart(2, '0')}`;
  }

  function appendChartElement(svg, name, attributes, text) {
    const element = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
    if (text !== undefined) element.textContent = text;
    svg.append(element);
  }

  function renderDailyChart() {
    const courseDays = dailyActualCourseKey === collection?.key ? dailyActualDays : {};
    const today = beijingDateKey();
    const recordedDates = Object.keys(courseDays)
      .filter(
        (date) =>
          Number.isFinite(dateNumber(date)) &&
          date <= today &&
          Number.isFinite(courseDays[date]) &&
          courseDays[date] > 0,
      )
      .sort();
    const signature = `${collection?.key}:${today}:${dailyActualRevision}`;
    if (panel.chartSignature === signature) return;
    panel.chartSignature = signature;

    if (!recordedDates.length) {
      panel.chartEmpty.hidden = false;
      panel.chartScroll.hidden = true;
      panel.dailyChart.replaceChildren();
      return;
    }

    panel.chartEmpty.hidden = true;
    panel.chartScroll.hidden = false;
    const firstDay = recordedDates[0];
    const dayCount = Math.max(1, Math.floor(dateNumber(today) - dateNumber(firstDay)) + 1);
    const dailyValues = Array.from({ length: dayCount }, (_, index) => {
      const date = dateKeyAtOffset(firstDay, index);
      return { date, value: courseDays[date] ?? 0 };
    });
    const maxValue = dailyValues.reduce(
      (maximum, { value }) => Math.max(maximum, value),
      60000,
    );
    const chartWidth = Math.max(280, 44 * (dayCount - 1) + 54);
    const chartHeight = 160;
    const left = 42;
    const right = 10;
    const top = 12;
    const bottom = 28;
    const plotHeight = chartHeight - top - bottom;
    const plotWidth = chartWidth - left - right;
    const xAt = (index) =>
      left + (dayCount === 1 ? plotWidth / 2 : (index / (dayCount - 1)) * plotWidth);
    const yAt = (value) => top + plotHeight - (value / maxValue) * plotHeight;
    const svg = panel.dailyChart;
    svg.setAttribute('viewBox', `0 0 ${chartWidth} ${chartHeight}`);
    svg.setAttribute('width', String(chartWidth));
    svg.setAttribute('height', String(chartHeight));
    svg.setAttribute('aria-label', `每日实际耗时折线图，共 ${dayCount} 天`);
    svg.style.width = `${chartWidth}px`;
    svg.replaceChildren();

    for (const fraction of [0, 0.5, 1]) {
      const y = top + plotHeight * (1 - fraction);
      appendChartElement(svg, 'line', {
        x1: left,
        x2: chartWidth - right,
        y1: y,
        y2: y,
        class: 'chart-grid',
      });
      appendChartElement(
        svg,
        'text',
        { x: left - 5, y: y + 3, 'text-anchor': 'end', class: 'chart-label' },
        formatDuration((maxValue * fraction) / 1000),
      );
    }

    const points = dailyValues.map(({ value }, index) => `${xAt(index)},${yAt(value)}`).join(' ');
    appendChartElement(svg, 'polyline', { points, class: 'chart-line' });
    dailyValues.forEach(({ value }, index) => {
      appendChartElement(svg, 'circle', { cx: xAt(index), cy: yAt(value), r: 2.5, class: 'chart-point' });
    });

    const labelStep = Math.max(1, Math.ceil((dayCount - 1) / 5));
    dailyValues.forEach(({ date }, index) => {
      if (index % labelStep !== 0 && index !== dayCount - 1) return;
      appendChartElement(
        svg,
        'text',
        { x: xAt(index), y: chartHeight - 7, 'text-anchor': 'middle', class: 'chart-label' },
        date.slice(5),
      );
    });
  }

  async function onTimerClick() {
    if (!timerReady || timerPending || !collection) return;

    timerPending = true;
    renderTimer();

    try {
      const result = await chrome.runtime.sendMessage({
        type: 'set-course-timer',
        course: collection.key,
        running: getCourseTimer().startedAt === null,
      });
      timerError = !result?.ok;
    } catch {
      timerError = true;
    } finally {
      timerPending = false;
      render();
    }
  }

  async function onClearTimerClick() {
    if (!timerReady || timerPending || !collection) return;

    timerPending = true;
    renderTimer();

    try {
      const result = await chrome.runtime.sendMessage({
        type: 'clear-course-stats',
        course: collection.key,
        videoKeys: collection.episodes?.map((episode) => episode.key) ?? [],
      });
      timerError = !result?.ok;
      if (result?.ok) {
        const videoKeys = collection.episodes?.map((episode) => episode.key) ?? [];
        clearCoursePlayback(collection.key, videoKeys);
        render();
      }
    } catch {
      timerError = true;
    } finally {
      timerPending = false;
      render();
    }
  }

  function createPanel() {
    const host = document.createElement('div');
    host.id = 'bilibili-watch-timer';
    const shadow = host.attachShadow({ mode: 'closed' });
    shadow.innerHTML = `
      <style>
        :host { all: initial; position: fixed; bottom: 20px; left: 20px; z-index: 10000; color-scheme: dark; }
        :host([hidden]), [hidden] { display: none !important; }
        .widget { display: grid; justify-items: start; gap: 6px; color: #fff; font: 14px/1.5 system-ui, sans-serif; }
        button, details { box-sizing: border-box; color: inherit; background: #000; border: 1px solid #383838;
          border-radius: 10px; box-shadow: 0 3px 14px #0005; }
        button { display: grid; place-items: center; width: 42px; height: 40px; padding: 0; cursor: pointer; }
        button:disabled { opacity: 0.65; cursor: default; }
        button:focus-visible, summary:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
        .icon { width: 0; height: 0; border-block: 7px solid transparent; border-left: 11px solid #ff656b;
          margin-left: 2px; }
        button[data-running="true"] .icon { box-sizing: border-box; width: 12px; height: 14px; margin-left: 0;
          border: solid #67df89; border-width: 0 4px; }
        details { position: relative; }
        details[open] { width: min(270px, calc(100vw - 40px)); }
        summary { display: flex; align-items: center; gap: 11px; padding: 7px 11px; list-style: none;
          cursor: pointer; font-weight: 600; }
        summary::-webkit-details-marker { display: none; }
        summary::after { content: ""; display: block; width: 6px; height: 6px; border: solid #fff;
          border-width: 1.5px 0 0 1.5px; transform: translateY(2px) rotate(45deg); }
        details[open] summary { position: absolute; top: 5px; right: 5px; width: 28px; height: 28px;
          justify-content: center; padding: 0; border-radius: 5px; }
        details[open] summary::after { transform: translateY(-2px) rotate(225deg); }
        details[open] .collapsed-time { display: none; }
        .body { padding: 12px 14px; }
        dl, p { margin: 0; }
        dl > div, .progress-heading, .progress-row { display: flex; align-items: center;
          justify-content: space-between; gap: 10px; }
        dl { padding-right: 26px; }
        dd, .fraction, .percent, .collapsed-time { margin: 0; font-variant-numeric: tabular-nums; }
        .progress, .status { border-top: 1px solid #383838; margin-top: 9px; padding-top: 8px; }
        .progress-heading { flex-wrap: wrap; }
        .progress-row { margin-top: 4px; }
        .actual-value { display: flex; align-items: center; }
        .clear-row { display: flex; justify-content: flex-end; margin-top: 8px; }
        .clear-timer { width: auto; height: 24px; padding: 2px 7px; font: inherit; font-size: 11px; }
        .estimated-time { margin-top: 6px; font-size: 12px; font-variant-numeric: tabular-nums; }
        .panel-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 9px; }
        .panel-actions button { width: auto; height: 30px; padding: 4px 9px; font: inherit; font-size: 12px;
          box-shadow: none; }
        .panel-actions button[aria-pressed="true"] { border-color: #67df89; color: #67df89; }
        .chart-view, .selection { border-top: 1px solid #383838; margin-top: 9px; padding-top: 8px; }
        .chart-heading { margin-bottom: 5px; font-weight: 600; }
        .chart-note, .chart-empty { color: #aaa; font-size: 11px; }
        .chart-scroll { max-width: 100%; overflow-x: auto; }
        .daily-chart { display: block; height: 160px; max-width: none; }
        .chart-grid { stroke: #383838; stroke-width: 1; }
        .chart-line { fill: none; stroke: #67df89; stroke-width: 2; }
        .chart-point { fill: #fff; }
        .chart-label { fill: #aaa; font: 10px system-ui, sans-serif; }
        .range-picker { margin-top: 8px; }
        .range-summary { margin-bottom: 6px; font-size: 12px; }
        .episode-list { display: grid; gap: 4px; max-height: 200px; overflow-y: auto; }
        .episode-row { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; align-items: center; gap: 4px; }
        .episode-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
        .episode-row button { width: auto; height: 26px; padding: 3px 6px; font: inherit; font-size: 11px; }
        .episode-row button[aria-pressed="true"] { border-color: #67df89; color: #67df89; }
        .fraction, .status, .storage { font-size: 12px; }
        progress { appearance: none; display: block; min-width: 0; flex: 1; height: 6px; border: 0;
          border-radius: 999px; overflow: hidden; background: #383838; }
        progress::-webkit-progress-bar { background: #383838; }
        progress::-webkit-progress-value { background: #fff; border-radius: inherit; }
        .percent { min-width: 5ch; text-align: right; }
      </style>
      <div class="widget">
        <button class="timer" type="button" data-running="false" aria-label="开始计时" disabled>
          <span class="icon" aria-hidden="true"></span>
        </button>
        <details>
          <summary aria-label="展开计时面板"><span class="collapsed-time">0:00</span></summary>
          <div class="body">
            <div class="data-view">
              <dl>
                <div><dt>实际耗时</dt><dd class="actual-value"><span class="actual">0:00</span></dd></div>
                <div><dt>原速累计</dt><dd class="original">0:00</dd></div>
                <div><dt>单位耗时</dt><dd class="unit-time">—</dd></div>
              </dl>
              <div class="clear-row">
                <button class="clear-timer" type="button" aria-label="清空当前合集的实际耗时和原速累计">清空</button>
              </div>
              <div class="progress" hidden>
                <div class="progress-heading">
                  <strong>当前进度</strong>
                  <span class="fraction"></span>
                </div>
                <div class="progress-row">
                  <progress max="1" aria-label="当前进度"></progress>
                  <span class="percent"></span>
                </div>
                <p class="estimated-time">预计：—</p>
              </div>
            </div>
            <div class="chart-view" hidden>
              <p class="chart-heading">每日实际耗时</p>
              <p class="chart-empty" hidden>暂无每日记录。</p>
              <div class="chart-scroll" hidden>
                <svg class="daily-chart" role="img" aria-label="本合集每日实际耗时折线图"></svg>
              </div>
              <p class="chart-note">每日记录从启用此功能后开始；此前的累计数据无法拆分到每天。</p>
            </div>
            <div class="panel-actions">
              <button class="range-toggle" type="button" aria-expanded="false">选集</button>
              <button class="period-toggle" type="button" aria-pressed="false">今日</button>
              <button class="chart-toggle" type="button" aria-pressed="false">图表</button>
            </div>
            <div class="selection" hidden>
              <div class="range-picker" hidden>
                <p class="range-summary"></p>
                <div class="episode-list"></div>
              </div>
            </div>
            <p class="status" hidden></p>
            <p class="storage" hidden></p>
          </div>
        </details>
      </div>
    `;

    const button = shadow.querySelector('.timer');
    const details = shadow.querySelector('details');
    const summary = details.querySelector('summary');
    const rangeToggle = shadow.querySelector('.range-toggle');
    const rangePicker = shadow.querySelector('.range-picker');
    const periodToggle = shadow.querySelector('.period-toggle');
    const chartToggle = shadow.querySelector('.chart-toggle');
    const episodeList = shadow.querySelector('.episode-list');
    const clearTimerButton = shadow.querySelector('.clear-timer');
    button.addEventListener('click', onTimerClick);
    clearTimerButton.addEventListener('click', onClearTimerClick);
    periodToggle.addEventListener('click', () => {
      statsPeriod = statsPeriod === 'today' ? 'all' : 'today';
      render();
    });
    chartToggle.addEventListener('click', () => {
      chartMode = !chartMode;
      render();
    });
    rangeToggle.addEventListener('click', () => {
      rangePicker.hidden = !rangePicker.hidden;
      panel.selection.hidden = rangePicker.hidden;
      rangeToggle.setAttribute('aria-expanded', String(!rangePicker.hidden));
      if (!rangePicker.hidden) renderSelection();
    });
    episodeList.addEventListener('click', (event) => {
      if (!(event.target instanceof Element)) return;
      const target = event.target.closest('button[data-endpoint]');
      if (!target || !collection?.episodes) return;

      const index = Number(target.dataset.index);
      if (!Number.isInteger(index) || !collection.episodes[index]) return;
      let { startIndex, endIndex } = collection;
      if (target.dataset.endpoint === 'start') {
        startIndex = index;
        if (startIndex > endIndex) endIndex = startIndex;
      } else {
        endIndex = index;
        if (endIndex < startIndex) startIndex = endIndex;
      }
      saveCourseRange(startIndex, endIndex);
    });
    details.addEventListener('toggle', () => {
      summary.setAttribute('aria-label', details.open ? '收起计时面板' : '展开计时面板');
      if (details.open) render();
    });
    document.body.append(host);

    return {
      host,
      button,
      clearTimerButton,
      details,
      collapsedTime: summary.querySelector('.collapsed-time'),
      actual: shadow.querySelector('.actual'),
      original: shadow.querySelector('.original'),
      unitTime: shadow.querySelector('.unit-time'),
      estimatedTime: shadow.querySelector('.estimated-time'),
      section: shadow.querySelector('.progress'),
      dataView: shadow.querySelector('.data-view'),
      chartView: shadow.querySelector('.chart-view'),
      chartEmpty: shadow.querySelector('.chart-empty'),
      chartScroll: shadow.querySelector('.chart-scroll'),
      dailyChart: shadow.querySelector('.daily-chart'),
      chartSignature: '',
      selection: shadow.querySelector('.selection'),
      rangeToggle,
      periodToggle,
      chartToggle,
      rangePicker,
      rangeSummary: shadow.querySelector('.range-summary'),
      episodeList,
      fraction: shadow.querySelector('.fraction'),
      progress: shadow.querySelector('progress'),
      percent: shadow.querySelector('.percent'),
      status: shadow.querySelector('.status'),
      storage: shadow.querySelector('.storage'),
    };
  }

  function getCourseTimer() {
    return timers[collection?.key] ?? initialTimer;
  }

  function getActualSeconds() {
    const timer = getCourseTimer();
    const currentRun = timer.startedAt === null ? 0 : Math.max(0, Date.now() - timer.startedAt);
    return (timer.elapsedMs + currentRun) / 1000;
  }

  function renderTimer(actual = getActualSeconds()) {
    if (!panel || !route) return;

    const running = getCourseTimer().startedAt !== null;
    const duration = formatDuration(actual);

    panel.button.dataset.running = String(running);
    panel.button.disabled = !timerReady || timerPending || !collection;
    panel.clearTimerButton.disabled = !timerReady || timerPending || !collection;
    panel.button.setAttribute('aria-label', running ? '暂停计时' : '开始计时');
    if (panel.collapsedTime.textContent !== duration) {
      panel.collapsedTime.textContent = duration;
      panel.actual.textContent = duration;
    }
  }

  function renderSelection() {
    if (!panel) return;

    const episodes = collection?.episodes ?? [];
    const hasSelection = episodes.length > 1;
    panel.rangeToggle.hidden = !hasSelection;
    if (!hasSelection) {
      panel.rangePicker.hidden = true;
      panel.selection.hidden = true;
      panel.rangeToggle.setAttribute('aria-expanded', 'false');
      renderedSelectionSignature = '';
      return;
    }

    const startIndex = collection.startIndex ?? 0;
    const endIndex = collection.endIndex ?? episodes.length - 1;
    panel.rangeSummary.textContent = `全集范围：${episodes[startIndex].title} — ${episodes[endIndex].title}`;
    panel.selection.hidden = panel.rangePicker.hidden;
    if (panel.rangePicker.hidden) return;

    const signature = `${collection.key}:${startIndex}:${endIndex}:${episodes.length}`;
    if (signature === renderedSelectionSignature) return;

    const scrollTop = panel.episodeList.scrollTop;
    const fragment = document.createDocumentFragment();
    for (let index = 0; index < episodes.length; index += 1) {
      const episode = episodes[index];
      const row = document.createElement('div');
      row.className = 'episode-row';

      const title = document.createElement('span');
      title.className = 'episode-title';
      title.textContent = `${index + 1}. ${episode.title}`;

      const startButton = document.createElement('button');
      startButton.type = 'button';
      startButton.dataset.endpoint = 'start';
      startButton.dataset.index = String(index);
      startButton.textContent = index === startIndex ? '开始集' : '设为开始';
      startButton.setAttribute('aria-pressed', String(index === startIndex));

      const endButton = document.createElement('button');
      endButton.type = 'button';
      endButton.dataset.endpoint = 'end';
      endButton.dataset.index = String(index);
      endButton.textContent = index === endIndex ? '结束集' : '设为结束';
      endButton.setAttribute('aria-pressed', String(index === endIndex));

      row.append(title, startButton, endButton);
      fragment.append(row);
    }
    panel.episodeList.replaceChildren(fragment);
    panel.episodeList.scrollTop = scrollTop;
    renderedSelectionSignature = signature;
  }

  function renderProgress(unitTime) {
    const activePlayer = getCurrentPlayer();
    const duration = collection?.total ?? activePlayer?.duration;
    panel.section.hidden = !Number.isFinite(duration) || duration <= 0;
    if (panel.section.hidden) return;

    const key = activePlayer ? playbackKey : (latestPosition?.key ?? playbackKey);
    const part = collection?.parts?.get(key);
    const currentTime = activePlayer?.currentTime ?? latestPosition?.seconds ?? 0;
    const partDuration = part?.duration ?? duration;
    const currentPosition = Number.isFinite(currentTime)
      ? Math.max(0, Math.min(currentTime, partDuration))
      : 0;
    let position = currentPosition;
    if (collection.episodes?.length > 1) {
      const episodeIndex = collection.episodes.findIndex((episode) => episode.key === key);
      if (episodeIndex < collection.startIndex) position = 0;
      else if (episodeIndex > collection.endIndex) position = duration;
      else position = part.offset + currentPosition;
    } else if (part) {
      position = part.offset + currentPosition;
    }
    const fraction = position / duration;
    panel.fraction.textContent = `${formatDuration(position)} / ${formatDuration(duration)}`;
    panel.percent.textContent = `${(fraction * 100).toFixed(1)}%`;
    panel.progress.value = fraction;

    const remaining = Math.max(0, duration - position);
    const estimate = unitTime === null ? remaining : remaining * unitTime;
    panel.estimatedTime.textContent = `预计：${formatEstimate(estimate)}后完成`;
  }

  function render() {
    if (!panel) return;
    panel.host.hidden = !route;
    if (!route) return;

    if (todayCoverageDate !== beijingDateKey()) rebuildWatchCoverage();
    const actual = getActualSeconds();
    renderTimer(actual);
    if (!panel.details.open) return;

    refreshDailyActual();
    const today = beijingDateKey();
    const todayActual =
      dailyActualCourseKey === collection?.key ? (dailyActualDays[today] ?? 0) / 1000 : 0;
    const displayedActual = statsPeriod === 'today' ? todayActual : actual;
    const displayedOriginal = statsPeriod === 'today' ? todayOriginalSeconds : originalSeconds;
    panel.actual.textContent = formatDuration(displayedActual);
    panel.original.textContent = formatDuration(displayedOriginal);
    panel.periodToggle.setAttribute('aria-pressed', String(statsPeriod === 'today'));
    panel.periodToggle.textContent = statsPeriod === 'today' ? '全部' : '今日';
    panel.periodToggle.hidden = chartMode;
    panel.periodToggle.disabled = !collection;
    panel.chartToggle.setAttribute('aria-pressed', String(chartMode));
    panel.chartToggle.textContent = chartMode ? '返回数据' : '图表';
    panel.chartToggle.disabled = !collection;
    panel.dataView.hidden = chartMode;
    panel.chartView.hidden = !chartMode;

    const unitTime =
      displayedActual > 0 && displayedOriginal > 0
        ? displayedActual / displayedOriginal
        : null;
    let unitTimeLabel = '—';
    if (unitTime !== null) {
      const ratio = unitTime < 0.01 ? '<0.01' : unitTime.toFixed(2);
      unitTimeLabel = `${ratio} 分钟/分钟`;
    }
    panel.unitTime.textContent = unitTimeLabel;

    const storageStatus = timerError
      ? '计时状态更新失败'
      : writeError
        ? '保存失败，正在重试'
        : readError
          ? '暂时无法读取历史记录'
          : '';
    panel.storage.hidden = !storageStatus;
    panel.storage.textContent = storageStatus;
    panel.status.hidden = !collectionStatus;
    panel.status.textContent = collectionStatus;
    renderProgress(unitTime);
    renderSelection();
    if (chartMode) renderDailyChart();
  }

  void connectStorage();
  document.addEventListener('pointerdown', onProgressPointerDown, true);
  document.addEventListener('pointerup', onProgressPointerUp, true);
  document.addEventListener('pointercancel', onProgressPointerCancel, true);
  addEventListener('pagehide', () => {
    samplePlayback();
    void saveSession();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      samplePlayback();
      void saveSession();
    }
  });

  syncRoute();
  syncPlayer();
  setInterval(() => {
    syncRoute();
    syncPlayer();
    render();
  }, 250);
  setInterval(() => {
    void saveSession();
  }, 2000);
})();
