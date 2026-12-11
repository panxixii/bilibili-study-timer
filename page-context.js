(function () {
  'use strict';

  // B 站把当前视频与番剧分集信息放在网页环境中，仅传递计时需要的字段。
  document.addEventListener('bilibili-watch-timer:read-context', () => {
    const state = window.__INITIAL_STATE__;
    if (!state) return;

    const video = state.videoData;
    const context = {
      video: video && {
        aid: video.aid,
        bvid: video.bvid,
        duration: video.duration,
        pages: video.pages,
        ugc_season: video.ugc_season,
      },
      seasonId: state.epInfo?.season_id ?? state.mediaInfo?.season_id,
      episodeId: state.epInfo?.id,
    };

    document.dispatchEvent(
      new CustomEvent('bilibili-watch-timer:page-context', { detail: JSON.stringify(context) }),
    );
  });
})();
