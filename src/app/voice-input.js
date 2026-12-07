// Voice message recording (MediaRecorder + AnalyserNode waveform) and
// Speech-to-Text (Web Speech API) extracted from index.html.
//
// Instantiated inside initMessenger with closure bindings injected via D.
// Absent module ⇒ inert stub in index.html so the rest of the app still boots.

export function createVoiceInput(D) {
  const {
    DOM, config, haptic, t, showToast, safeSetHTML, dbg, autoHeight,
    encryptFor, relaySend, fanOut, dbPut, appendMsg, renderContacts,
    correctedNow, genMsgId,
    activeContact, myId, myPubB64, myName,
  } = D;

  let _mediaRecorder = null;
  let _recTimer = null;
  let _recStartTs = 0;
  let _starting = false;
  let _generation = 0;
  let _maxTimer = null;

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
  if (voiceBtn) {
    voiceBtn.addEventListener('click', async () => {
      const contact = activeContact();
      haptic.tap();
      if (_mediaRecorder && _mediaRecorder.state === 'recording') {
        _mediaRecorder.stop();
        _setBtnIcon(voiceBtn, 'ico-stop', false);
        voiceBtn.classList.remove('voice-recording');
        voiceBtn.setAttribute('aria-pressed', 'false');
        DOM.get('voice-rec-indicator')?.remove();
        clearInterval(_recTimer); _recTimer = null;
        return;
      }
      if (!contact || _starting) return;
      // Voice still has no group transport — refuse BEFORE recording, not after a full take is recorded.
      if (contact.isGroup) { showToast(t('groupNoVoice'), 'error'); return; }
      const recipient = { id: contact.id, pubB64: contact.pubB64 };
      const sender = { id: myId(), pub: myPubB64() }, generation = _generation;
      const valid = () => generation === _generation && myId() === sender.id && myPubB64() === sender.pub && activeContact()?.id === recipient.id && activeContact()?.pubB64 === recipient.pubB64 && !activeContact()?.blocked;
      _starting = true;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (!valid()) { stream.getTracks().forEach(tr => tr.stop()); showToast(t('toastSendFail'), 'error'); return; }
        const chunks = [];
        const recorder = new MediaRecorder(stream, {
          mimeType: MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm',
        });
        _mediaRecorder = recorder;
        recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };

        let _audioCtx = null, _analyser = null, _waveRaf = null;
        try {
          const AudioCtx = window.AudioContext || window.webkitAudioContext;
          if (AudioCtx) {
            _audioCtx = new AudioCtx();
            const source = _audioCtx.createMediaStreamSource(stream);
            _analyser = _audioCtx.createAnalyser();
            _analyser.fftSize = 64;
            source.connect(_analyser);
          }
        } catch {}

        recorder.onstop = async () => {
          stream.getTracks().forEach(tr => tr.stop());
          if (_mediaRecorder === recorder) {
            clearInterval(_recTimer); _recTimer = null;
            clearTimeout(_maxTimer); _maxTimer = null;
            _setBtnIcon(voiceBtn, 'ico-stop', false);
            voiceBtn.classList.remove('voice-recording');
            voiceBtn.setAttribute('aria-pressed', 'false');
            DOM.get('voice-rec-indicator')?.remove();
          }
          if (_waveRaf) cancelAnimationFrame(_waveRaf);
          if (_audioCtx) try { _audioCtx.close(); } catch {}
          _audioCtx = null; _analyser = null;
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
        _mediaRecorder.start();
        _recStartTs = Date.now();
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
          _recTimer = setInterval(() => {
            const s = Math.floor((Date.now() - _recStartTs) / 1000);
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
              _waveRaf = requestAnimationFrame(updateWave);
            };
            updateWave();
          }
        }
        _maxTimer = setTimeout(() => { if (recorder.state === 'recording') recorder.stop(); }, config.VOICE_MAX_MS);
      } catch (err) { dbg(err, 'voice'); showToast(t('toastMicDenied'), 'error'); }
      finally { _starting = false; }
    });
  }

  // v3.3: AI — Speech-to-Text (Web Speech API)
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const sttBtn = DOM.get('b-msg-stt');
  let _sttActive = false;
  let _recognition = null;
  if (SpeechRecognition && sttBtn) {
    sttBtn.classList.remove('hidden');
    _recognition = new SpeechRecognition();
    _recognition.continuous = false;
    _recognition.interimResults = true;
    _recognition.lang = navigator.language || 'en-US';
    _recognition.onresult = (ev) => {
      const input = DOM.get('msg-input');
      let final = '', interim = '';
      for (let i = 0; i < ev.results.length; i++) {
        if (ev.results[i].isFinal) final += ev.results[i][0].transcript;
        else interim += ev.results[i][0].transcript;
      }
      input.value = final || interim;
      autoHeight(input);
    };
    _recognition.onend = () => {
      _sttActive = false;
      sttBtn.classList.remove('color-g', 'color-r');
      sttBtn.classList.add('color-t3');
      _setBtnIcon(sttBtn, 'ico-rec', false);
      sttBtn.setAttribute('aria-pressed', 'false');
    };
    _recognition.onerror = (e) => {
      _sttActive = false;
      sttBtn.classList.remove('color-g', 'color-r');
      sttBtn.classList.add('color-t3');
      if (e.error !== 'no-speech') showToast(t('toastServerError') + ': ' + e.error, 'error');
    };
    sttBtn.addEventListener('click', () => {
      if (_sttActive) { _recognition.stop(); _sttActive = false; return; }
      _sttActive = true;
      sttBtn.classList.remove('color-g', 'color-t3');
      sttBtn.classList.add('color-r');
      _setBtnIcon(sttBtn, 'ico-rec', true);
      sttBtn.setAttribute('aria-pressed', 'true');
      _recognition.start();
    });
  }

  // Release mic and clear timers on account switch without firing onstop.
  function cleanup() {
    _generation++;
    clearTimeout(_maxTimer); _maxTimer = null;
    if (_mediaRecorder && _mediaRecorder.state === 'recording') {
      try {
        const mrStream = _mediaRecorder.stream;
        _mediaRecorder.onstop = null;
        _mediaRecorder.stop();
        if (mrStream) mrStream.getTracks().forEach(tr => tr.stop());
      } catch (e) { dbg(e); }
    }
    if (_recTimer) { clearInterval(_recTimer); _recTimer = null; }
    if (_sttActive && _recognition) {
      try { _recognition.stop(); } catch (e) { dbg(e); }
      _sttActive = false;
    }
  }

  return { cleanup };
}
