import 'dart:convert';
import 'dart:io';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:http/http.dart' as http;

import '../auth/session.dart';
import '../config.dart';
import 'errors.dart';
import 'gradio.dart';
import 'kiku_server.dart';

/// The generation models the app offers, as in the web studio.
enum Model {
  flash('ACE Music V1 Flash', 'Songs, instrumentals and score-based covers.');

  const Model(this.label, this.blurb);
  final String label, blurb;

  /// Runs on ACE-Music's ZeroGPU Space when it can take the job, otherwise on Kiku's Modal GPU.
  bool get modal => true;
}

/// Which models can do each studio task.
final supports = <String, List<Model>>{
  for (final task in ['part','instrumental','song','cover']) task: [Model.flash],
};

class _Spec {
  const _Spec({this.fixed, this.audio = true, this.min = 3, this.max = 240, this.waiting});

  /// Analysis and writing run on the Hugging Face engine.
  final String? fixed;
  final bool audio;
  final double min, max;
  final String? waiting;
}

const _specs = <String, _Spec>{
  'cover': _Spec(max: 300),
  'part': _Spec(audio: false),
  'split': _Spec(fixed: 'engine', max: 360),
  'score': _Spec(fixed: 'engine', max: 300, waiting: 'Waiting for a GPU to read the score…'),
  'lyrics': _Spec(fixed: 'engine', max: 300, waiting: 'Waiting for a GPU to listen to the words…'),
  'transcribe': _Spec(fixed: 'engine', min: 5, max: 600, waiting: 'Waiting for a GPU to write your score…'),
  'song': _Spec(audio: false),
  'instrumental': _Spec(audio: false),
  'enhance': _Spec(fixed: 'engine', audio: false),
  'sample': _Spec(fixed: 'engine', audio: false),
};

num _num(Map<String, Object?> input, String name, num fallback, num min, num max) {
  final raw = input[name];
  final value = raw is num ? raw : num.tryParse('${raw ?? ''}');
  return (value == null || !value.isFinite ? fallback : value).clamp(min, max);
}

String _text(Map<String, Object?> input, String name) => (input[name] ?? '').toString().trim();
Object? _json(Object? value) {
  if (value is! String) return value is Map ? value : null;
  try {
    return jsonDecode(value);
  } catch (_) {
    return null;
  }
}

/// Runs jobs on whichever engine serves them and fetches their files.
class Engine {
  Engine(this.settings, this.auth);
  final Settings settings;
  final AuthService auth;

  KikuServer get _server => KikuServer(settings.appOrigin, auth.token);

  Future<List<dynamic>> noteTimes(Map<String, dynamic> score, CancelToken cancel) async {
    final client = http.Client();
    cancel.onCancel(client.close);
    try {
      final summary = score['summary'] as Map?;
      final response = await client.post(Uri.parse('${settings.appOrigin}/api/score-notes'),
        headers: {'Authorization': 'Bearer ${auth.token}', 'Content-Type': 'application/json'},
        body: jsonEncode({'abc': score['abc'], 'clock': summary?['clock'], 'beats': summary?['beats']}));
      cancel.check();
      if (response.statusCode != 200) throw const KikuException('Could not time the score. Check the studio server.');
      return jsonDecode(response.body) as List<dynamic>;
    } finally {
      client.close();
    }
  }

  /// Runs [job] with [input] (and [audio], a WAV, when the job takes audio) and
  /// returns its result: the same shape the web app's jobs return, with files
  /// as [Download]s.
  Future<Map<String, dynamic>> run(
    String job,
    Map<String, Object?> input, {
    File? audio,
    Model? model,
    required CancelToken cancel,
    required StatusFn status,
    ProgressFn? progress,
  }) async {
    final spec = _specs[job];
    if (spec == null) throw ArgumentError('Unknown job $job');
    const allowed = [Model.flash];
    final chosen = spec.fixed != null ? null : (model ?? allowed.first);
    if (chosen != null && !allowed.contains(chosen)) {
      throw KikuException('${chosen.label} cannot do this. Choose ${allowed.map((m) => m.label).join(' or ')}.');
    }
    if (spec.audio && audio == null && job != 'part') throw const KikuException('There was no audio to send.');
    final client = http.Client();
    cancel.onCancel(client.close);
    try {
      // Flash tries ACE-Music's own ZeroGPU Space first, on the user's allowance, and moves
      // to Kiku's Modal GPU when ZeroGPU cannot take it, as the web app does.
      if (chosen == Model.flash && const ['song', 'instrumental', 'part', 'cover'].contains(job)) {
        final song = await _spaceSong(job, input, audio);
        if (song != null) {
          try {
            return await _runFlashSpace(job, song, client, cancel, status, progress);
          } catch (error) {
            if (cancel.cancelled || error is SignedOut || error is Cancelled || !_unavailable.hasMatch(error.toString())) rethrow;
            status('ZeroGPU could not take this right now. Moving it to the Modal GPU…');
          }
        }
      }
      final modal = spec.fixed == 'modal' || (chosen != null && chosen.modal);
      final Map<String, dynamic> result;
      if (modal) {
        if (audio != null && (job == 'cover' || job == 'part')) {
          final words = job == 'cover' && input['voice'] == 'sing' && _text(input, 'lyrics').isEmpty;
          final score = await run('score', {'words': words}, audio: audio, cancel: cancel, status: status);
          if (_text(score, 'abc').isEmpty) throw const KikuException('No score was detected.');
          input = {...input, 'abc': score['abc'], if (words) 'lyrics': (score['summary'] as Map?)?['lyrics'] ?? ''};
          audio = null;
        }
        final fields = <String, String>{
          for (final entry in input.entries)
            if (entry.value != null) entry.key: entry.value is String ? entry.value as String : jsonEncodeIfNeeded(entry.value),
          if (chosen != null) 'model': chosen.name,
        };
        result = await _server.runModal(job, fields,
            audio: audio, client: client, cancel: cancel, status: status, progress: progress);
        return _files(result);
      }
      final gradio = GradioClient(settings.engineOrigin, auth.token, client);
      status(audio != null ? 'Sending your audio…' : 'Connecting to the studio…');
      final file = audio != null ? await gradio.upload(audio) : null;
      cancel.check();
      final outputs = await gradio.run('/$job', _args(job, input, file),
          status: status, waiting: spec.waiting ?? 'Waiting for an available GPU…');
      cancel.check();
      result = _shape(job, outputs, gradio.file);
      progress?.call(const Progress(fraction: 1, eta: 0, running: true));
      return result;
    } on SignedOut {
      auth.expire();
      rethrow;
    } catch (error) {
      if (cancel.cancelled) throw const Cancelled();
      if (error is KikuException || error is Cancelled) rethrow;
      final message = error.toString();
      if (RegExp(r'\b401\b|unauthori[sz]ed|invalid.*token', caseSensitive: false).hasMatch(message)) {
        auth.expire();
        throw const SignedOut();
      }
      throw KikuException(explain(message.replaceFirst(RegExp(r'^(ClientException|SocketException|Exception):\s*'), '')));
    } finally {
      client.close();
    }
  }

  /// Failures that mean ZeroGPU could not serve the job, not that the request is wrong.
  static final _unavailable = RegExp(
      r'quota|exceed|allowance|gpu|cuda|out of memory|timed? ?out|timeout|\b(429|50\d)\b|too many|busy|queue|<!doctype html|<html|bad gateway|starting|sleeping|unavailable|connection|socket|network|turned the request away|closed the connection|without an audio',
      caseSensitive: false);

  /// About how long sung lyrics take, for a song with no length given.
  static int _lengthFor(String lyrics) {
    final lines = lyrics.split('\n').map((l) => l.trim()).where((l) => l.isNotEmpty).toList();
    final sections = lines.where((l) => RegExp(r'^\[.*\]$').hasMatch(l)).length, sung = lines.length - sections;
    return (sung * 4.2 + sections * 5 + 10).round().clamp(60, Defaults.flashLongest);
  }

  /// Tempo, key and metre the writer planned, as words for the caption: the Space takes no separate fields.
  static String _facts(Map<String, Object?> input) {
    final meta = _json(input['meta']);
    if (meta is! Map) return '';
    final list = [
      if (meta['bpm'] is num && (meta['bpm'] as num) > 0) '${(meta['bpm'] as num).round()} BPM',
      if (meta['keyscale'] is String && (meta['keyscale'] as String).isNotEmpty) meta['keyscale'],
      if (meta['timesignature'] != null && '${meta['timesignature']}'.isNotEmpty) '${'${meta['timesignature']}'.split('/').first}/4 time',
    ];
    return list.isEmpty ? '' : ' ${list.join(', ')}.';
  }

  /// Seconds in a 16-bit WAV, read from its header; null for anything else.
  static Future<double?> _wavSeconds(File file) async {
    final raf = await file.open();
    try {
      final head = await raf.read(4096);
      if (head.length < 44 || String.fromCharCodes(head.sublist(0, 4)) != 'RIFF') return null;
      final data = ByteData.sublistView(head);
      final rate = data.getUint32(24, Endian.little), channels = data.getUint16(22, Endian.little), bits = data.getUint16(34, Endian.little);
      if (rate == 0 || channels == 0 || bits == 0) return null;
      for (int at = 12; at + 8 <= head.length;) {
        final id = String.fromCharCodes(head.sublist(at, at + 4)), size = data.getUint32(at + 4, Endian.little);
        if (id == 'data') return size / (rate * channels * bits / 8);
        at += 8 + size + (size & 1);
      }
      return null;
    } finally {
      await raf.close();
    }
  }

  /// The request as the Flash Space takes it, or null when only Modal can make it.
  Future<_SpaceSong?> _spaceSong(String job, Map<String, Object?> input, File? audio) async {
    if (_text(input, 'abc').isNotEmpty || _text(input, 'edits').isNotEmpty) return null;
    if (_num(input, 'temperature', 1, .5, 1.5) != 1 || _num(input, 'cfg', 1, 1, 2) != 1) return null;
    final style = _text(input, 'style');
    if (style.isEmpty) return null;
    final seed = _num(input, 'seed', -1, -1, 2147483647).toInt();
    if (job == 'cover') {
      // The Space keeps the recording's chords; new harmony needs the score, on Modal.
      if (audio == null || _text(input, 'harmony') == 'free') return null;
      final seconds = await _wavSeconds(audio);
      if (seconds == null || seconds < 3 || seconds > Defaults.flashLongest) return null;
      final sing = _text(input, 'voice') != 'play', lyrics = sing ? _text(input, 'lyrics') : '';
      return _SpaceSong('${sing ? '' : 'Instrumental only. '}$style', lyrics, seconds, seed, audio, sing && lyrics.isEmpty);
    }
    // A part that follows the project needs the project's score, on Modal.
    if (job == 'part' && audio != null) return null;
    final lyrics = job == 'song' ? _text(input, 'lyrics') : '';
    if (job == 'song' && lyrics.isEmpty) return null;
    var seconds = _num(input, 'duration', -1, -1, 600).toDouble();
    if (seconds > Defaults.flashLongest) return null;
    if (seconds <= 0) seconds = job == 'song' ? _lengthFor(lyrics).toDouble() : 60;
    final lead = job == 'song' ? '' : 'Instrumental only. ${job == 'part' ? 'Feature ${_text(input, 'instrument')}. ' : ''}';
    var caption = '$lead$style${_facts(input)}';
    if (caption.length > 2400) caption = caption.substring(0, 2400);
    return _SpaceSong(caption, lyrics, math.max(10, seconds), seed, null, false);
  }

  /// Make a song on ACE-Music's Flash Space with the user's token. A cover's
  /// recording is uploaded first; the Space transcribes it and follows its tune.
  Future<Map<String, dynamic>> _runFlashSpace(String job, _SpaceSong song, http.Client client, CancelToken cancel,
      StatusFn status, ProgressFn? progress) async {
    var lyrics = song.lyrics;
    if (song.needsWords && song.cover != null) {
      final words = await run('lyrics', const {}, audio: song.cover, cancel: cancel, status: status);
      lyrics = _text(words, 'lyrics');
      if (lyrics.isEmpty) throw const KikuException('No words were found to sing. Add lyrics, or make an instrumental cover.');
    }
    final gradio = GradioClient(Defaults.flashOrigin, auth.token, client);
    status('Connecting to ZeroGPU…');
    var cover = '';
    if (song.cover != null) {
      status('Sending your audio…');
      cover = (await gradio.upload(song.cover!))['path'] as String;
    }
    cancel.check();
    final random = math.Random.secure();
    final runId = List.generate(16, (_) => random.nextInt(256).toRadixString(16).padLeft(2, '0')).join();
    double heard = 0;
    String abc = '', plan = '';
    Map? done;
    await gradio.run('/studio_stream', [song.caption, lyrics, song.seconds, song.seed, false, cover, runId],
        status: status, waiting: 'Waiting for a ZeroGPU slot…', onData: (value) {
      final payload = value.isNotEmpty ? value.first : null;
      if (payload is! Map) return;
      if (payload['done'] == true) {
        done = payload;
        return;
      }
      if (payload['plan'] is String && (payload['plan'] as String).isNotEmpty) plan = payload['plan'] as String;
      if (payload['abc'] is String && (payload['abc'] as String).isNotEmpty) abc = payload['abc'] as String;
      final frames = payload['frames'], rate = payload['sample_rate'];
      if (frames is num && rate is num && rate > 0) heard += frames / rate;
      final text = payload['status'];
      if (text is String && text.isNotEmpty) {
        status(text.replaceFirst(RegExp(r'\s+\d+ s$'), '') + (heard > 0 ? ' · ${heard.round()} s ready' : ''));
      }
      progress?.call(Progress(fraction: math.min(.98, heard / song.seconds), running: true));
    });
    cancel.check();
    final url = done?['mp3_url'];
    if (url is! String || url.isEmpty) throw const KikuException('The song stopped without an audio file.');
    final audio = Download(url.startsWith('http') ? url : '${Defaults.flashOrigin}$url', 'flash.mp3');
    final seed = int.tryParse(RegExp(r'seed (\d+)').firstMatch('${done?['status'] ?? ''}')?.group(1) ?? '');
    final report = {'seed': ?seed, 'model': 'flash'};
    progress?.call(const Progress(fraction: 1, eta: 0, running: true));
    const status0 = 'ACE Music V1 Flash';
    return switch (job) {
      'part' => {'status': status0, 'audio': audio, 'prompt': song.caption},
      'cover' => {'status': status0, 'audio': audio, 'abc': abc, 'lyrics': lyrics, 'prompt': song.caption, 'report': report},
      _ => {'status': status0, 'audio': audio, 'abc': abc, 'seed': seed, 'report': report, 'plan': plan},
    };
  }

  static String jsonEncodeIfNeeded(Object? value) => value is num || value is bool ? '$value' : jsonEncode(value);

  /// Modal results name files by paths on Kiku's server.
  Map<String, dynamic> _files(Map<String, dynamic> result) => {
    for (final entry in result.entries) entry.key: Download.from(entry.value) ?? entry.value,
  };

  /// The endpoint's arguments for jobs the Hugging Face engine runs.
  List<dynamic> _args(String job, Map<String, Object?> input, Map<String, dynamic>? audio) {
    switch (job) {
      case 'enhance':
        return [null, _text(input, 'caption'), _text(input, 'lyrics')];
      case 'sample':
        return [_text(input, 'query'), _text(input, 'instrumental') == 'true', _text(input, 'language')];
      case 'split':
      case 'lyrics':
        return [audio];
      case 'score':
        return [audio, _text(input, 'words') != 'false'];
      case 'transcribe':
        return [audio, 0, _num(input, 'duration', 30, 5, 600), false, false];
    }
    throw KikuException('$job does not run on the Hugging Face engine.');
  }

  Map<String, dynamic> _shape(String job, List<dynamic> data, Download? Function(Object?) file) {
    Object? at(int i) => i < data.length ? data[i] : null;
    final status = (at(0) ?? '').toString();
    switch (job) {
      case 'enhance':
        return {'status': status, 'caption': at(1), 'meta': _json(at(2))};
      case 'sample':
        return {'status': status, 'caption': at(1), 'lyrics': at(2), 'meta': _json(at(3))};
      case 'split':
        return {'status': status, 'vocals': file(at(1)), 'drums': file(at(2)), 'bass': file(at(3)), 'other': file(at(4))};
      case 'score':
        return {'status': status, 'abc': (at(1) ?? '').toString(), 'summary': _json(at(2))};
      case 'lyrics':
        return {'status': status, 'lyrics': (at(1) ?? '').toString()};
      case 'transcribe':
        final abc = at(5);
        if (abc is! String || abc.trim().isEmpty) throw const KikuException('No editable score was returned. Try another recording.');
        final downloads = at(4) is List ? (at(4) as List).map(file).whereType<Download>().toList() : <Download>[];
        return {'status': status, 'abc': abc, 'downloads': downloads, 'pdf': file(at(2)), 'audio': file(at(3)), 'timing': _json(at(6))};
    }
    return {'status': status};
  }

  /// Fetches a result file. Files on Kiku's server and on the engine both need
  /// the user's token. Gateway hiccups are retried; the finished job is not lost.
  Future<Uint8List> fetch(Download file, {CancelToken? cancel}) async {
    final url = file.url.startsWith('/') ? '${settings.appOrigin}${file.url}' : file.url;
    final client = http.Client();
    cancel?.onCancel(client.close);
    try {
      for (int attempt = 0; attempt < 5; attempt++) {
        if (attempt > 0) await Future<void>.delayed(Duration(seconds: 2 * attempt));
        cancel?.check();
        try {
          final response = await client.get(Uri.parse(url), headers: {'Authorization': 'Bearer ${auth.token}'});
          if (response.statusCode == 200) return response.bodyBytes;
          if (response.statusCode == 401) {
            auth.expire();
            throw const SignedOut();
          }
          if (response.statusCode == 404 || response.statusCode == 403) {
            throw const KikuException('That file has expired. Run the step again.');
          }
        } on SignedOut {
          rethrow;
        } on KikuException {
          rethrow;
        } catch (_) {
          cancel?.check();
        }
      }
      throw const KikuException('The result could not be downloaded. Try again; your project is safe.');
    } finally {
      client.close();
    }
  }

  /// FLUX 3 Image Klein artwork for a song as WebP, and the seed it used, from the Kiku Art
  /// ZeroGPU Space on the user's own token. The lyrics are not used: the model would paint them.
  Future<(Uint8List, int?)> cover({required String title, required String caption, required String lyrics}) async {
    final client = http.Client();
    try {
      final gradio = GradioClient(Defaults.artOrigin, auth.token, client);
      final outputs = await gradio.run('/cover', [title, caption, -1],
          status: (_) {}, waiting: 'Waiting for a GPU to paint the cover…');
      final image = gradio.file(outputs.isNotEmpty ? outputs[0] : null);
      if (image == null) throw const KikuException('The cover art could not be made. Try again.');
      final seed = outputs.length > 1 ? outputs[1] : null;
      return (await fetch(image), seed is num ? seed.toInt() : null);
    } on SignedOut {
      auth.expire();
      rethrow;
    } finally {
      client.close();
    }
  }
}

/// A song request as ACE-Music's Flash Space takes it.
class _SpaceSong {
  const _SpaceSong(this.caption, this.lyrics, this.seconds, this.seed, this.cover, this.needsWords);
  final String caption, lyrics;
  final double seconds;
  final int seed;
  final File? cover;
  final bool needsWords;
}
