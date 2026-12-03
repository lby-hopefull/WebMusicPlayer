// ========== 后台标签页：释放显存 ==========
// 标签页不可见时浏览器不再出帧，但页面里保留下来的合成层纹理（毛玻璃背板、
// 模糊色斑、被 translateZ / will-change 提升的图层）仍会占着显存。这里给根元素
// 挂上 tab-idle（见 css/performance.css 第 21 节），让整棵界面树进入
// content-visibility: hidden 的跳过状态：合成层与纹理随之释放，布局缓存保留，
// 回来时不需要整体重排。恢复可见要先摘类，再让歌词重建，避免在隐藏状态下测量。
function setTabIdle(idle) {
  document.documentElement.classList.toggle('tab-idle', idle);
}
setTabIdle(document.hidden);
document.addEventListener('visibilitychange', () => {
  setTabIdle(document.hidden);
  if (!document.hidden) refreshLyricsAfterVisible();
});

// ========== 初始化 ==========
(async()=>{
  await initDB();

  // 初始化 DOM 缓存
  initDomCache();

  // 加载设置
  const volumeSetting = await dbGet('setting', 'volume');
  if(volumeSetting) {
    document.getElementById('volumeSlider').value = volumeSetting.data;
    audio.volume = volumeSetting.data / 100;
  }
  const volumeValue=document.getElementById('volumeValue');
  if(volumeValue) volumeValue.textContent=Math.round(document.getElementById('volumeSlider').value);
  // 启动时统一同步一次高亮比例（进度条此刻是 0%，音量是刚恢复的值）
  syncAllRangeFills();
  // 加载播放模式
  const playModeSetting = await dbGet('setting', 'playMode');
  if(playModeSetting && playModeSetting.data) {
    document.getElementById('playMode').value = playModeSetting.data;
  }
  // 加载歌曲列表排序状态（歌曲列表页与管理弹窗的排序组件共用同一份）
  const listSortSetting = await dbGet('setting', 'listSort');
  if(listSortSetting && listSortSetting.data){
    if(listSortSetting.data.key) listSortKey = listSortSetting.data.key;
    if(listSortSetting.data.dir) listSortDir = listSortSetting.data.dir;
  }
  syncListSortControls();
  // 恢复各歌单的展开状态：列表重渲染后据此恢复，不会莫名收起
  const expandedSetting = await dbGet('setting', 'expandedLists');
  if(expandedSetting && Array.isArray(expandedSetting.data)){
    expandedSetting.data.forEach(name=>expandedLists.add(name));
  }
  // 下拉框由 select.js 接管显示，程序改动取值后同步按钮文案
  syncAllCustomSelects();
  
  // 播放模式改变时保存 —— 事件接线统一收口到 bindings.js
  
  // 加载歌词延迟
  await loadLyricDelay();
  
  try {
    const response = await fetch('/music_list');
    if (response.ok) {
      const serverTracks = await response.json();
      const savedTracks = await dbGet('playlist', 'all');
      // 启动时即按名称自然序排序，与写入时保持同一份顺序
      tracks = sortSongsInPlace([...new Set([...(savedTracks?.data || []), ...serverTracks])]);
      await dbPut('playlist', 'all', tracks);
    } else {
      throw new Error('服务器响应错误');
    }
  } catch (error) {
    console.error('获取服务器列表失败：', error);
    const saved = await dbGet('playlist', 'all');
    if (saved) tracks = saved.data || [];
    else tracks = [];
  }

  // 启动即归一化：无论走服务器列表还是本地缓存，都让 tracks / 全部歌曲 / playlist.all
  // 保持同一份「按名称排序」的结果（排序在同一份数组引用上就地完成）
  const lists = await loadLists();
  lists['全部歌曲'] = sortSongsInPlace(tracks);
  await dbPut('playlist', 'all', tracks);
  await saveLists(lists);
  const savedQueue = await dbGet('currentList', 'queue');
  const lastSong = await dbGet('currentList', 'lastSong');
  const lastProgress = await dbGet('currentList', 'lastProgress');
  if(savedQueue && savedQueue.data && savedQueue.data.length > 0) {
    currentQueue = savedQueue.data;
  } else {
    currentQueue = [...tracks];
    await dbPut('currentList', 'queue', currentQueue);
  }

  // 恢复上次播放的歌曲和进度
  if(lastSong && lastSong.data && currentQueue.includes(lastSong.data)) {
    currentTrack = currentQueue.indexOf(lastSong.data);
    // 不自动播放，只加载
    const name = currentQueue[currentTrack];
    let audioUrl;
    const cached = await getMusic(name);
    if(cached){
      const blob = new Blob([cached],{type:'audio/mpeg'});
      audioUrl = URL.createObjectURL(blob);
      audio.src = audioUrl;
      loadSongMetadata(name, blob);
    } else {
      audioUrl = '/music_play?file='+encodeURIComponent(name);
      audio.src = audioUrl;
      loadSongMetadata(name, audioUrl);
    }
    
    // 恢复进度
    if(lastProgress && lastProgress.data && lastProgress.data.song === name) {
      audio.addEventListener('loadedmetadata', function onLoaded() {
        if(audio.duration && lastProgress.data.progress < audio.duration * 0.95) {
          audio.currentTime = lastProgress.data.progress;
        }
        audio.removeEventListener('loadedmetadata', onLoaded);
      });
    }
  }

  renderPlaylist();
  renderLists();
  renderStats();
  renderManageList();

  // 历史数据回填：此前已缓存的歌曲缺少元信息记录，延后在后台补一次，不阻塞启动
  setTimeout(() => { backfillSongMeta().catch(e => console.warn('元信息回填失败：', e)); }, 1500);
})();

window.addEventListener('beforeunload', async () => {
  await saveCurrentProgress();
});
