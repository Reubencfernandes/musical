import 'dart:convert';
import 'dart:io';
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

  /// Runs on Kiku's private Modal GPUs rather than the user's ZeroGPU allowance.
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

  /// Z-Image Turbo artwork for a song as WebP, and the seed it used, from the Kiku Art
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
