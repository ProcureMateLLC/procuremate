# ProcureMate

Camera-based inventory tracking for shelters, clinics, food banks, care facilities and other places with a supply room.

A camera watches a shelf. When someone takes something or puts it back, ProcureMate works out what moved, asks a person to confirm it, and updates the count. When stock runs low, it suggests moving surplus from another room before buying more.

This project is no longer in active development. The code is published as a reference, and the hosted service is offline.

## What it does

- **Shelf monitoring.** A Python runtime on the facility's own computer reads the camera stream, detects hands reaching into a chosen area, and sends a short clip of that moment to a vision model to identify the product. Continuous video stays on the machine.
- **Review before counting.** Camera readings go to a review queue by default. A workspace can opt in to automatic updates for readings that pass stricter checks.
- **Move before buy.** A reorder engine compares stock with target levels across every room in a building, then recommends an internal move, a purchase, or nothing.
- **Purchasing.** Price research across vendors, store comparison, carts, ordering and receiving.
- **Invoice and shelf-photo reading.** Claude extracts line items from invoices and counts from photos.
- **Argus, a chat assistant.** It answers inventory questions and can propose actions, which a person confirms.
- **Mobile and desktop apps.** A handheld app for counting, receiving and requests, and a desktop app that runs the camera software.

## Tech stack

| Part            | Built with                                                   |
| --------------- | ------------------------------------------------------------ |
| Web app and API | Next.js 15, React 19, TypeScript, Tailwind                   |
| Database        | Supabase Postgres with row-level security, pgTAP tests       |
| Mobile          | React Native, Expo                                           |
| Desktop         | Electron                                                     |
| Camera runtime  | Python, OpenCV, ONNX Runtime, MediaPipe palm detection       |
| AI              | Anthropic Claude, Google Gemini                              |
| Other services  | Stripe, Resend, Upstash Redis, Sentry, PostHog, Tavily, Zinc |

## Repository layout

```
apps/web/               Next.js app and API routes
apps/mobile/            React Native handheld app
apps/desktop/           Electron app that bundles the camera runtime
agent/                  Python camera runtime and evaluation tools
packages/shared-types/  Database types and shared contracts
supabase/               Migrations, seed data and database tests
fixtures/               Contract and evaluation data used by the tests
```

Good places to start reading:

- `apps/web/lib/inventory/reorder-engine.ts`: the move-or-buy decision
- `agent/procuremate_agent/inference/`: hand tracking, reach detection and clip building
- `apps/web/lib/chat/actions/`: how the assistant proposes and confirms actions
- `supabase/tests/`: tenant isolation and stock-safety tests

## Running it locally

You need Node 24, Docker and the [Supabase CLI](https://supabase.com/docs/guides/cli).

```bash
npm ci
supabase start                       # prints a local URL and keys
cp .env.example apps/web/.env.local  # paste them in here
npm run dev                          # http://localhost:3000
```

The Supabase values are enough to start the app. AI features need an Anthropic key, and camera clip reading needs a Gemini key. Other integrations stay off until you add their keys. `.env.example` describes each setting.

## Tests

```bash
npm run typecheck
npm run lint
npm run test
npm run db:test    # needs Docker
```

The camera runtime has its own suite:

```bash
cd agent
python -m pip install -e ".[dev]"
python -m pytest
```

## License

[MIT](LICENSE). Bundled fonts and the MediaPipe hand model keep their own licenses, which sit beside those files.
