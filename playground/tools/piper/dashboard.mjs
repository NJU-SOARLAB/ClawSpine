// Read-only hardware projection for the native DSH Robot Dashboard.
export function attachDashboard(ctx, robot, { state, image, busy, sessionId, modelDir, measuredMounts, estimatedBaseSpacingM }) {
  ctx.inject(['clawspineMedia', 'clawspineRobotModel', 'sessionController'], async web => {
    const controller = new AbortController();
    const signal = controller.signal;
    const sessions = web.get('sessionController');
    const { items } = await sessions.list({}, signal);
    if (!items.some(item => item.sessionId === sessionId)) {
      await sessions.create({ sessionId, cwd: robot.config.workspace, agentPreset: 'standard' });
    }
    const robotId = robot.config.robotId;
    const provider = web.get('clawspineMedia').registerProvider(`piper:${robotId}`);
    const model = modelDir && await web.get('clawspineRobotModel').registerProvider({ providerId: `piper:${robotId}`, rootDir: modelDir, entryFile: 'piper.urdf' });
    const listeners = new Set();
    let snapshot, timer, revision = 0;
    const frames = new Map();
    const clearFrame = kind => { const frame = frames.get(kind); if (frame) provider.revoke(frame.url); frames.delete(kind); };
    const disposePort = web.provide('clawspineTelemetry', {
      getSnapshot: id => id === robotId ? snapshot : undefined,
      listRobotIds: () => snapshot ? [robotId] : [],
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    });
    let measured, received = 0, error;
    const publish = () => {
      const obs = robot.getSettings().observations;
      const arms = Object.entries(measured ?? {});
      const synchronized = arms.length > 0 && arms.every(([,s]) => !s.error) && !error && Date.now() - received < 5000;
      const joints = obs.joints ? Object.fromEntries(arms.flatMap(([arm,s]) => (s.jointsDeg ?? []).map((v,i) => [`${arm}_joint${i+1}`, v*Math.PI/180]))) : undefined;
      const stopped = robot.stoppedReason || arms.some(([,s]) => s.armStatus === 1);
      const reason = robot.stoppedReason ?? error ?? arms.map(([arm,s]) => s.error ? `${arm}: ${s.error}` : `${arm}: CAN ${s.controlMode} · ${s.enabled.filter(Boolean).length}/6 motors enabled · fault ${s.fault}`).join(' | ');
      snapshot = { robotId, revision: ++revision, synchronized, observedAtMs: Date.now(), capturedAtMs: received || Date.now(),
        state: { joints, ...(model ? {model: {format: 'urdf', localView: true, entryUrl: model.entryUrl, revision: model.revision, upAxis: 'z'}} : {}), media: [...frames.values()].filter(f => obs[f.kind]), safety: {
          state: stopped ? 'ESTOP_LATCHED' : arms.some(([,s]) => s.fault || s.armStatus) ? 'FAULT' : synchronized ? 'ACTIVE' : 'BOOTING', reason: model && !measuredMounts && arms.length > 1 ? `${reason} · ${estimatedBaseSpacingM ? `深度估算基座间距 ${estimatedBaseSpacingM} m，朝向未标定` : '3D 基座间距为示意布局，尚未测量'}` : reason } } };
      for (const listener of listeners) listener(snapshot);
    };
    const refresh = async () => {
      if (!busy()) {
        try { measured = await state(); received = Date.now(); error = undefined; }
        catch (e) { measured = undefined; error = e.message.split('\n')[0]; }
      }
      if (signal.aborted) return;
      publish();
      const obs = robot.getSettings().observations;
      if (obs.rgb || obs.depth) {
        try {
          const incoming = await image(obs.rgb);
          if (signal.aborted) return;
          const present = new Set();
          for (const { bytes, stream, ...meta } of incoming) {
            const kind = stream === 'depth' ? 'depth' : 'rgb';
            if (!robot.getSettings().observations[kind]) continue;
            const media = provider.publish({ robotId, kind, mediaType: meta.mediaType, data: bytes, ttlMs: 15000 });
            clearFrame(kind); frames.set(kind, { ...media, ...meta, kind, width: 640, height: 480 }); present.add(kind);
          }
          for (const kind of frames.keys()) if (!present.has(kind)) clearFrame(kind);
        } catch { if (!signal.aborted) for (const kind of frames.keys()) clearFrame(kind); }
      }
      if (!signal.aborted) { publish(); timer = setTimeout(refresh, 750); }
    };
    const unsubscribe = robot.onSettingsChange(() => { for (const kind of frames.keys()) if (!robot.getSettings().observations[kind]) clearFrame(kind); publish(); });
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); unsubscribe(); listeners.clear(); provider.dispose(); model?.dispose(); return disposePort(); };
  });
}
