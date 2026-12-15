import 'dart:math' as math;
import 'dart:typed_data';
import 'dart:ui' show ImageFilter;

import 'package:flutter/material.dart';

import '../api/errors.dart';
import 'theme.dart';

/// A song's artwork: its generated cover when it has one, otherwise the same
/// gradient the web app draws from the song's id.
///
/// While a cover is being painted ([painting]) the gradient breathes, softly
/// blurred, and the painting arrives blurred and sharpens into place. A cover
/// saved earlier simply fades in: it is not being made, so it never looks like
/// it is loading. No rings or spinners, as in the web app.
class SongArt extends StatefulWidget {
  const SongArt({super.key, required this.id, this.size = 56, this.cover, this.child, this.painting = false});
  final String id;
  final double size;
  final Uint8List? cover;
  final Widget? child;
  final bool painting;

  @override
  State<SongArt> createState() => _SongArtState();
}

class _SongArtState extends State<SongArt> with TickerProviderStateMixin {
  late final _breath = AnimationController(vsync: this, duration: const Duration(milliseconds: 1300));
  late final _reveal = AnimationController(vsync: this, duration: const Duration(milliseconds: 1600), value: 1);
  bool _watched = false;

  @override
  void initState() {
    super.initState();
    _sync(null);
  }

  @override
  void didUpdateWidget(SongArt old) {
    super.didUpdateWidget(old);
    _sync(old);
  }

  void _sync(SongArt? old) {
    // A new cover hides the old one while it is painted, and the old one returns if painting fails.
    final making = widget.painting;
    if (making) _watched = true;
    final still = WidgetsBinding.instance.platformDispatcher.accessibilityFeatures.disableAnimations;
    if (making && !still && !_breath.isAnimating) _breath.repeat(reverse: true);
    if (!making && _breath.isAnimating) _breath.stop();
    // A cover arriving while it was being painted sharpens from a blur.
    if (old != null && widget.cover != null && !identical(old.cover, widget.cover) && _watched && !still) _reveal.forward(from: 0);
  }

  @override
  void dispose() {
    _breath.dispose();
    _reveal.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final id = widget.id, size = widget.size, cover = widget.cover;
    int h = 0;
    for (final c in id.codeUnits) {
      h = (h * 31 + c) & 0xffffffff;
    }
    final a = h % 360, b = (a + 40 + (h >> 9) % 80) % 360;
    final x = 20 + (h >> 4) % 60, y = 20 + (h >> 12) % 60;
    final radius = BorderRadius.circular(size * 0.2);
    final gradient = Stack(
      fit: StackFit.expand,
      children: [
        DecoratedBox(
          decoration: BoxDecoration(
            gradient: LinearGradient(
              begin: Alignment.topLeft,
              end: Alignment.bottomRight,
              colors: [HSLColor.fromAHSL(1, a.toDouble(), .7, .42).toColor(), HSLColor.fromAHSL(1, ((a + 300) % 360).toDouble(), .55, .18).toColor()],
            ),
          ),
        ),
        DecoratedBox(
          decoration: BoxDecoration(
            gradient: RadialGradient(
              center: Alignment(x / 50 - 1, y / 50 - 1),
              radius: .8,
              colors: [HSLColor.fromAHSL(1, b.toDouble(), .85, .66).toColor(), Colors.transparent],
            ),
          ),
        ),
      ],
    );
    final making = widget.painting;
    return ClipRRect(
      borderRadius: radius,
      child: SizedBox.square(
        dimension: size,
        child: Stack(
          fit: StackFit.expand,
          children: [
            gradient,
            if (making)
              AnimatedBuilder(
                animation: _breath,
                builder: (context, child) => Opacity(
                  opacity: .55 + .45 * Curves.easeInOut.transform(_breath.value),
                  child: Transform.scale(scale: 1.25 + .08 * _breath.value, child: child),
                ),
                child: ImageFiltered(imageFilter: ImageFilter.blur(sigmaX: size * .18, sigmaY: size * .18), child: gradient),
              ),
            if (cover != null && !making)
              AnimatedBuilder(
                animation: _reveal,
                builder: (context, child) {
                  final t = Curves.easeOutCubic.transform(_reveal.value), blur = (1 - t) * size * .3;
                  return Transform.scale(
                    scale: 1 + .12 * (1 - t),
                    child: blur < .05 ? child : ImageFiltered(imageFilter: ImageFilter.blur(sigmaX: blur, sigmaY: blur), child: child),
                  );
                },
                child: Image.memory(cover, fit: BoxFit.cover, gaplessPlayback: true, errorBuilder: (_, _, _) => const SizedBox()),
              ),
            ?widget.child,
          ],
        ),
      ),
    );
  }
}

/// A thin progress meter like the web app's song and job lanes.
class Meter extends StatelessWidget {
  const Meter({super.key, required this.value});
  final double value;
  @override
  Widget build(BuildContext context) => TweenAnimationBuilder<double>(
    tween: Tween(end: value.clamp(0.0, 1.0)),
    duration: (MediaQuery.maybeDisableAnimationsOf(context) ?? false) ? Duration.zero : const Duration(milliseconds: 420),
    curve: Curves.easeOutCubic,
    builder: (context, value, _) => ClipRRect(
      borderRadius: BorderRadius.circular(2),
      child: LinearProgressIndicator(value: value, minHeight: 4),
    ),
  );
}

/// How far a job looks done, by the web app's rule: the engine's fraction when
/// it reports one, otherwise an estimate from the queue's ETA or elapsed time.
double shownProgress({required DateTime began, DateTime? running, double? fraction, DateTime? etaAt}) {
  final now = DateTime.now();
  if (running == null) return (now.difference(began).inMilliseconds / 1000 / 1200).clamp(0.0, 0.05);
  final elapsed = now.difference(running).inMilliseconds / 1000;
  final guess = etaAt != null
      ? elapsed / (elapsed + (etaAt.difference(now).inMilliseconds / 1000).clamp(1.0, double.infinity))
      : 1 - math.exp(-elapsed / 75);
  final known = fraction ?? 0.0;
  return (known > guess * 0.97 ? known : guess * 0.97).clamp(0.0, 0.97);
}

class ErrorBanner extends StatelessWidget {
  const ErrorBanner({super.key, required this.message, this.onClose});
  final String message;
  final VoidCallback? onClose;
  @override
  Widget build(BuildContext context) {
    final colors = KikuColors.of(context);
    return Container(
      margin: const EdgeInsets.symmetric(vertical: 10),
      padding: const EdgeInsets.fromLTRB(14, 10, 6, 10),
      decoration: BoxDecoration(
        color: Color.alphaBlend(accent.withValues(alpha: .08), colors.panel),
        border: Border.all(color: accent.withValues(alpha: .35)),
        borderRadius: BorderRadius.circular(12),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Expanded(child: Padding(padding: const EdgeInsets.only(top: 2), child: Text(message, style: const TextStyle(fontSize: 13, height: 1.5)))),
          if (onClose != null) IconButton(visualDensity: VisualDensity.compact, onPressed: onClose, icon: const Icon(Icons.close, size: 18), tooltip: 'Dismiss'),
        ],
      ),
    );
  }
}

/// A rounded card section with an optional title.
class Panel extends StatelessWidget {
  const Panel({super.key, required this.child, this.padding = const EdgeInsets.all(18)});
  final Widget child;
  final EdgeInsets padding;
  @override
  Widget build(BuildContext context) => Card(child: Padding(padding: padding, child: child));
}

class EmptyNote extends StatelessWidget {
  const EmptyNote({super.key, required this.icon, required this.text});
  final IconData icon;
  final String text;
  @override
  Widget build(BuildContext context) {
    final colors = KikuColors.of(context);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 28, horizontal: 8),
      child: Row(
        children: [
          Icon(icon, size: 18, color: colors.muted),
          const SizedBox(width: 10),
          Expanded(child: Text(text, style: TextStyle(color: colors.muted, height: 1.5))),
        ],
      ),
    );
  }
}

/// Shows an error as a snack bar, in words people can act on.
void showError(BuildContext context, Object error) {
  if (error is Cancelled) return;
  ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text(describe(error))));
}

void showNote(BuildContext context, String text) =>
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text(text), duration: const Duration(seconds: 3)));

/// A two-step delete: the first tap asks, the second deletes.
Future<bool> confirmDelete(BuildContext context, String what) async =>
    await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text('Delete $what?'),
        content: const Text('It is removed from your library on Hugging Face.'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('Keep it')),
          FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('Delete')),
        ],
      ),
    ) ??
    false;
