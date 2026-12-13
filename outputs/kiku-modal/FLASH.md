# ACE Music V1 Flash

Run these commands from the repository root with a configured Modal profile.
The smoke test takes a two-voice SheetSage2 ABC file and uses a paid GPU.

    modal run outputs/kiku-modal/flash_app.py::smoke --score path/to/score.abc
    modal deploy outputs/kiku-modal/flash_app.py

Set MODAL_FLASH_ORIGIN to the URL printed by deploy. Set MODAL_PROXY_KEY and
MODAL_PROXY_SECRET only in the Next.js server environment. Deploy the web app
before updating mobile. The web server also supplies /api/score-notes to mobile.
Existing deployments and saved recordings are independent of this migration.

Flash uses the pinned source revision in flash_app.py and downloads model
weights to kiku-flash-weights. It writes generated WAVs to kiku-flash-results.
The service requires Modal proxy auth. The web server signs downloads for
the requesting user. The model and the Gradio adapter use different Hub
versions, so Gradio dependencies are isolated from model subprocesses.

For a local regression check, run the following from outputs/kiku-ai with
Chrome installed and Playwright available to Node. The argument is an ABC
file with notes during the opening bars. This uses muted offline Web Audio
and a simulated SheetSage2 response. It does not submit a GPU job.

    node ../../work/check-flash-studio.cjs path/to/score.abc
