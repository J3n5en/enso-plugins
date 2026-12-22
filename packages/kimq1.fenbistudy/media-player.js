/* The playback loader uses the private renderer bridge for every resource. */
function createFenbiPlayer(call, video, status) {
  const VIRTUAL = /^https:\/\/fenbi-media\.invalid\/([a-f0-9-]{36})$/;
  let active;
  let player;
  let objectUrl;

  function close() {
    if (!active) return;
    const previous = active;
    active = null;
    player?.destroy();
    player = null;
    video.pause();
    video.removeAttribute('src');
    video.load();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = null;
    status('');
    void call('mediaClose', previous).catch(() => {});
  }

  async function readBytes(scope, descriptor, canceled) {
    const buffer = new Uint8Array(descriptor.bytes);
    for (let offset = 0; offset < buffer.length; offset += scope.chunkSize) {
      if (active !== scope || canceled()) throw new Error('播放已关闭。');
      const { base64 } = await call('mediaChunk', { attemptId: scope.attemptId, ticket: scope.ticket, transfer: descriptor.transfer, offset });
      const bytes = Uint8Array.from(atob(base64), (byte) => byte.charCodeAt(0));
      if (bytes.length !== Math.min(scope.chunkSize, buffer.length - offset)) throw new Error('面试媒体分段不完整。');
      buffer.set(bytes, offset);
    }
    return buffer;
  }

  async function resource(scope, url, format, range) {
    const id = VIRTUAL.exec(url)?.[1];
    if (!id || active !== scope) throw new Error('面试媒体地址已失效。');
    return call('mediaLoad', { attemptId: scope.attemptId, ticket: scope.ticket, resource: id, format, ...range });
  }

  function hlsLoader(scope) {
    return class BridgeLoader {
      context = null;
      stats = {
        aborted: false, loaded: 0, retry: 0, total: 0, chunkCount: 0, bwEstimate: 0,
        loading: { start: 0, first: 0, end: 0 }, parsing: { start: 0, end: 0 },
        buffering: { start: 0, first: 0, end: 0 },
      };

      abort() { this.stats.aborted = true; }
      destroy() { this.abort(); }

      load(context, _config, callbacks) {
        this.context = context;
        const { stats } = this;
        stats.loading.start = performance.now();
        const canceled = () => stats.aborted || active !== scope;
        const binary = context.responseType === 'arraybuffer';
        const range = context.rangeEnd > 0 ? { start: context.rangeStart, end: context.rangeEnd } : {};
        void (async () => {
          try {
            const descriptor = await resource(scope, context.url, binary ? 'segment' : 'playlist', range);
            if (canceled()) return;
            stats.loading.first = performance.now();
            const data = binary ? (await readBytes(scope, descriptor, canceled)).buffer : descriptor.text;
            if (canceled()) return;
            stats.loading.end = performance.now();
            stats.total = stats.loaded = binary ? data.byteLength : data.length;
            callbacks.onSuccess({ url: context.url, data, code: 200 }, stats, context, null);
          } catch (error) {
            if (!canceled()) {
              status(error.message || '无法读取面试媒体。');
              callbacks.onError({ code: 0, text: error.message }, context, null, stats);
            }
          }
        })();
      }
    };
  }

  async function open(attemptId, descriptor) {
    close();
    const scope = { ...descriptor, attemptId };
    active = scope;
    status('正在读取面试媒体…');
    if (scope.playlist) {
      const Hls = globalThis.Hls;
      if (!Hls?.isSupported()) throw new Error('当前宿主不支持此 HLS 媒体。');
      player = new Hls({ enableWorker: false, lowLatencyMode: false, enableEmsgMetadataCues: false,
        maxBufferLength: 16, maxMaxBufferLength: 24, loader: hlsLoader(scope) });
      player.on(Hls.Events.MANIFEST_PARSED, () => { if (active === scope) status(''); });
      player.on(Hls.Events.ERROR, (_event, data) => {
        if (data.fatal && active === scope && !status()) status('此面试媒体无法播放。');
      });
      player.attachMedia(video);
      player.loadSource(scope.url);
    } else {
      const descent = await resource(scope, scope.url, 'direct');
      const bytes = await readBytes(scope, descent, () => false);
      if (active !== scope) return;
      objectUrl = URL.createObjectURL(new Blob([bytes], { type: descent.mime }));
      video.src = objectUrl;
      status('');
    }
  }

  return { close, open };
}
