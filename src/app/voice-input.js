// Voice message recording (MediaRecorder + AnalyserNode waveform) and
// Speech-to-Text (Web Speech API) extracted from index.html.
//
// Instantiated inside initMessenger with closure bindings injected via D.
// Absent module ⇒ inert stub in index.html so the rest of the app still boots.

export function createVoiceInput(D) {
  const {
    DOM, config, haptic, t, showToast, safeSetHTML, dbg, autoHeight,
    activeContact, myId, myPubB64, signal,
  } = D;

  let take = null;
  let recognition = null;

  function captureGuard(contact) {
    const { id, pubB64 } = contact;
    const account = myId(), pub = myPubB64();
    return () => {
      const current = activeContact();
      return !signal?.aborted && myId() === account && myPubB64() === pub &&
        current && current.id === id && current.pubB64 === pubB64 && !current.blocked;
    };
  }

  // The voice/dictation buttons each carry two line icons (idle / active).
  // State changes swap which icon is hidden; writing emoji into textContent
  // (the old approach) destroyed the shared SVG icon set on first use.
  function _setBtnIcon(btn, activeCls, active) {
    btn.querySelectorAll('.ico').forEach(svg => {
      svg.classList.toggle('hidden', svg.classList.contains(activeCls) !== active);
    });
  }

  // v3.3: Voice message recording
  const voiceBtn = DOM.get('b-msg-voice');
  function releaseTake() {
    const old = take;
    if (!old) return;
    take = null;
    const { recorder, stream, audioCtx } = old;
    if (recorder) {
      recorder.onstop = recorder.ondataavailable = null;
      try { if (recorder.state !== 'inactive') recorder.stop(); } catch (e) { dbg(e); }
    }
    stream?.getTracks().forEach(tr => tr.stop());
    clearInterval(old.timer);
    clearTimeout(old.limit);
    if (old.frame != null) cancelAnimationFrame(old.frame);
    if (audioCtx) try { audioCtx.close().catch(dbg); } catch (e) { dbg(e); }
    _setBtnIcon(voiceBtn, 'ico-stop', false);
    voiceBtn.classList.remove('voice-recording');
    voiceBtn.setAttribute('aria-pressed', 'false');
    DOM.get('voice-rec-indicator')?.remove();
  }

  if (voiceBtn) {
    voiceBtn.addEventListener('click', async () => {
      const contact = activeContact();
      haptic.tap();
      if (take?.recorder?.state === 'recording') { take.recorder.stop(); return; }
      if (!contact || contact.blocked || take) return;
      // Voice still has no group transport — refuse BEFORE recording, not after a full take is recorded.
      if (contact.isGroup) { showToast(t('groupNoVoice'), 'error'); return; }
      const valid = captureGuard(contact);
      const session = {};
      take = session;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (take !== session) { stream.getTracks().forEach(tr => tr.stop()); return; }
        session.stream = stream;
        if (!valid()) { releaseTake(); return; }
        const chunks = [];
        const recorder = new MediaRecorder(stream, {
          mimeType: MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm',
        });
        session.recorder = recorder;
        recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };

        let _analyser = null;
        try {
          const AudioCtx = window.AudioContext || window.webkitAudioContext;
          if (AudioCtx) {
            session.audioCtx = new AudioCtx();
            const source = session.audioCtx.createMediaStreamSource(stream);
            _analyser = session.audioCtx.createAnalyser();
            _analyser.fftSize = 64;
            source.connect(_analyser);
          }
        } catch (e) { dbg(e, 'voice-waveform'); }

        recorder.onstop = async () => {
          if (take !== session) return;
          releaseTake();
          const blob = new Blob(chunks, { type: recorder.mimeType });
          if (blob.size < 100) return; // Too short
          const maxSize = config.FILE_MAX;
          if (blob.size > maxSize) { showToast(t('toastVoiceLong'), 'error'); return; }
          const file = new File([blob], 'voice-' + Date.now() + '.webm', { type: blob.type });
          const cur = activeContact();
          if (cur?.isGroup) { showToast(t('groupNoVoice'), 'error'); return; }
          if (!valid()) { showToast(t('toastSendFail'), 'error'); return; }
          try { if (await D.sendFile(file)) haptic.success(); }
          catch (err) { dbg(err, 'voice-send'); showToast(t('toastSendFailed'), 'error'); }
        };
        recorder.start();
        const started = Date.now();
        _setBtnIcon(voiceBtn, 'ico-stop', true);
        voiceBtn.classList.add('voice-recording');
        voiceBtn.setAttribute('aria-pressed', 'true');
        haptic.send();
        // v3.6: Recording indicator with timer + waveform
        const bar = DOM.get('msg-input-bar');
        if (bar) {
          const ind = document.createElement('div');
          ind.id = 'voice-rec-indicator';
          ind.className = 'voice-rec-ind';
          safeSetHTML(ind, '<span class="rec-dot"></span><span class="rec-timer">0:00</span><span class="rec-wave"><span></span><span></span><span></span><span></span><span></span></span>');
          bar.insertBefore(ind, bar.firstChild);
          session.timer = setInterval(() => {
            const s = Math.floor((Date.now() - started) / 1000);
            const timerEl = ind.querySelector('.rec-timer');
            if (timerEl) timerEl.textContent = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
          }, 500);
          if (_analyser && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            const bars = ind.querySelectorAll('.rec-wave span');
            const dataArray = new Uint8Array(_analyser.frequencyBinCount);
            const updateWave = () => {
              _analyser.getByteFrequencyData(dataArray);
              for (let i = 0; i < bars.length; i++) {
                const val = dataArray[i * 2 + 2] || 0;
                bars[i].style.height = Math.max(4, val / 8) + 'px';
              }
              session.frame = requestAnimationFrame(updateWave);
            };
            updateWave();
          }
        }
        session.limit = setTimeout(() => { if (recorder.state === 'recording') recorder.stop(); }, config.VOICE_MAX_MS);
      } catch (err) {
        if (take !== session) return;
        releaseTake();
        dbg(err, 'voice'); showToast(t('toastMicDenied'), 'error');
      }
    }, { signal });
  }

  // v3.3: AI — Speech-to-Text (Web Speech API)
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const sttBtn = DOM.get('b-msg-stt');
  function finishDictation() {
    recognition = null;
    sttBtn.classList.remove('color-g', 'color-r');
    sttBtn.classList.add('color-t3');
    _setBtnIcon(sttBtn, 'ico-rec', false);
    sttBtn.setAttribute('aria-pressed', 'false');
  }

  function cancelDictation() {
    const old = recognition;
    if (!old) return;
    finishDictation();
    try { if (old.abort) old.abort(); else old.stop(); } catch (e) { dbg(e); }
  }

  if (SpeechRecognition && sttBtn) {
    sttBtn.classList.remove('hidden');
    sttBtn.addEventListener('click', () => {
      const contact = activeContact();
      try {
        // A user stop can still produce a final result. A chat change cannot.
        if (recognition) { recognition.stop(); return; }
        if (!contact || contact.blocked) return;
        const valid = captureGuard(contact);
        const input = DOM.get('msg-input');
        let previous = input.value;
        const session = new SpeechRecognition();
        recognition = session;
        session.continuous = false;
        session.interimResults = true;
        session.lang = navigator.language || 'en-US';
        session.onresult = (ev) => {
          if (recognition !== session) return;
          if (!valid() || input.value !== previous) { cancelDictation(); return; }
          let final = '', interim = '';
          for (let i = 0; i < ev.results.length; i++) {
            const result = ev.results[i];
            if (result.isFinal) final += result[0].transcript;
            else interim += result[0].transcript;
          }
          input.value = final || interim;
          previous = input.value;
          autoHeight(input);
        };
        session.onend = () => { if (recognition === session) finishDictation(); };
        session.onerror = (e) => {
          if (recognition !== session) return;
          finishDictation();
          if (e.error !== 'no-speech') showToast(t('toastServerError') + ': ' + e.error, 'error');
        };
        sttBtn.classList.remove('color-g', 'color-t3');
        sttBtn.classList.add('color-r');
        _setBtnIcon(sttBtn, 'ico-rec', true);
        sttBtn.setAttribute('aria-pressed', 'true');
        session.start();
      } catch (e) {
        cancelDictation();
        dbg(e, 'dictation'); showToast(t('toastMicDenied'), 'error');
      }
    }, { signal });
  }

  function cleanup() {
    releaseTake();
    cancelDictation();
  }

  return { cleanup };
}
