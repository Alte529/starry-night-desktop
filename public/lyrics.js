/* 本地歌词库（纯离线，不联网）。
   键 = 歌曲 id（与 app.js TRACK_DEFS 的 id 一致），值 = 标准 LRC 文本。
   双语约定：同一时间戳写两行 = 第一行原文、第二行中文释义（播放时原文+中文同时显示）。
   翻译在导入时完成并写入本文件；播放时离线显示，不联网翻译。
   导入歌曲时把歌词登记到这里；无歌词的歌曲可不登记（界面显示"暂无歌词"）。
   示例：
   window.LYRICS = {
     t01: "[00:12.50]Why am I standing alone in the twilight\n[00:12.50]为何我独自站在暮色里\n[00:18.20]Let me go no more lonely nights\n[00:18.20]让我走吧 不再有孤独的夜晚"
   };
*/
window.LYRICS = {};