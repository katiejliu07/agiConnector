const pauseMs = 700;
const recognitionErrors = {
  'not-allowed': 'Turn on microphone access for the Board in your browser to use voice.',
  'service-not-allowed': 'This browser blocked speech recognition.',
  'audio-capture': 'This browser could not access a microphone.',
  'network': 'The browser could not reach its speech recognition service.',
  'language-not-supported': 'This browser cannot recognize speech in your current language.',
};

function speechChunks(markdown) {
  const text = markdown
    .replace(/^[ \t]*(?:\x60{3,}|~{3,}).*[\s\S]*?^[ \t]*(?:\x60{3,}|~{3,})[ \t]*$/gm, '')
    .replace(/!?\[([^\]]*)\]\([^\n)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/^[ \t]*(?:#{1,6} |>\s*|[-*] )/gm, '')
    .replace(/[\x60*_]/g, '')
    .replace(/\s+/g, ' ').trim();
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    const limit = Math.min(start + 240, text.length);
    const sample = text.slice(start, limit);
    const sentence = sample.search(/[.!?](?:\s|$)/);
    const space = sample.lastIndexOf(' ');
    const end = sentence >= 0 ? start + sentence + 1 : limit < text.length && space > 0 ? start + space : limit;
    const chunk = text.slice(start, end).trim();
    if (chunk) chunks.push(chunk);
    start = end;
  }
  return chunks;
}

export function talkVoice({ onState, onTranscript, onError }) {
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const synthesis = window.speechSynthesis;
  const supported = Boolean(Recognition && synthesis && window.SpeechSynthesisUtterance);
  const language = navigator.language || 'en-US';
  let active;
  let input;
  let utterance;
  let timer;
  let transcript = '';
  let hearing = false;
  let pausedForSpeech = false;
  let replies = [];

  function update(status = '') {
    onState(Boolean(active), status);
  }

  function stop(message) {
    clearTimeout(timer);
    active = false;
    transcript = '';
    hearing = pausedForSpeech = false;
    replies = [];
    if (input) {
      const recording = input;
      input = undefined;
      try { recording.abort(); } catch {}
    }
    if (utterance) {
      utterance = undefined;
      synthesis.cancel();
    }
    update();
    if (message) onError(message);
  }

  function flushTranscript() {
    const text = transcript.trim();
    transcript = '';
    if (text) onTranscript(text);
  }

  function play() {
    if (!active || utterance) return;
    if (!replies.length) {
      pausedForSpeech = false;
      timer = setTimeout(startListening, 200);
      return;
    }
    pausedForSpeech = true;
    update('Dot is speaking');
    const speech = new SpeechSynthesisUtterance(replies.shift());
    speech.lang = language;
    utterance = speech;
    speech.onend = () => {
      if (utterance !== speech) return;
      utterance = undefined;
      play();
    };
    speech.onerror = () => {
      if (utterance !== speech) return;
      utterance = undefined;
      replies = [];
      pausedForSpeech = false;
      onError('The browser could not read Dot’s reply aloud.');
      startListening();
    };
    try { synthesis.speak(speech); }
    catch { speech.onerror(); }
  }

  function settle() {
    if (!active || hearing) return;
    flushTranscript();
    if (replies.length) {
      pausedForSpeech = true;
      if (input) {
        try { input.abort(); }
        catch {
          input = undefined;
          play();
        }
      } else play();
    } else if (input) {
      update('Listening…');
    }
  }

  function afterPause() {
    clearTimeout(timer);
    timer = setTimeout(settle, pauseMs);
  }

  function startListening() {
    if (!active || input || pausedForSpeech) return;
    try {
      const recording = new Recognition();
      const current = () => active && input === recording;
      input = recording;
      recording.lang = language;
      recording.continuous = true;
      recording.interimResults = true;
      recording.onstart = () => {
        if (current()) update('Listening…');
      };
      recording.onspeechstart = () => {
        if (!current() || pausedForSpeech) return;
        hearing = true;
        clearTimeout(timer);
      };
      recording.onspeechend = () => {
        if (!current() || pausedForSpeech) return;
        hearing = false;
        afterPause();
      };
      recording.onresult = event => {
        if (!current() || pausedForSpeech) return;
        const draft = [];
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const result = event.results[i];
          const text = result[0]?.transcript?.trim();
          if (!text) continue;
          if (result.isFinal) transcript += (transcript ? ' ' : '') + text;
          else draft.push(text);
        }
        const caption = [transcript, ...draft].filter(Boolean).join(' ');
        if (caption) update(caption);
        if (!hearing) afterPause();
      };
      recording.onerror = event => {
        if (!current() || event.error === 'aborted' || event.error === 'no-speech') return;
        stop(recognitionErrors[event.error] || 'The browser could not recognize speech. Try voice again.');
      };
      recording.onend = () => {
        if (!current()) return;
        input = undefined;
        hearing = false;
        clearTimeout(timer);
        flushTranscript();
        if (replies.length) play();
        else timer = setTimeout(startListening, 350);
      };
      recording.start();
    } catch {
      stop('The browser could not start the microphone. Check its permissions and try voice again.');
    }
  }

  return {
    toggle() {
      if (active) {
        stop();
      } else if (!supported) {
        onError('Voice is unavailable in this browser. Use a browser with speech recognition and read-aloud support.');
      } else {
        active = true;
        update('Starting microphone…');
        startListening();
      }
    },
    reply(text) {
      if (!active || !text) return;
      const chunks = speechChunks(text);
      if (!chunks.length) return;
      replies.push(...chunks);
      if (!utterance) afterPause();
    },
    stop,
  };
}
