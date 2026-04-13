# sortie

Project and task management dashboard built with SvelteKit. Organize work into projects with milestones, configurable statuses, labels, and a kanban board.

## Features

- **Multiple Projects** -- each with its own workflow, milestones, and labels
- **Kanban Board** -- drag-and-drop task management with configurable columns
- **Milestones** -- group tasks into phases with due dates and progress tracking
- **Labels & Priorities** -- color-coded labels and priority levels
- **Task Dependencies** -- blocker relationships between tasks
- **Comments** -- threaded discussion on tasks
- **Agent Integration** -- REST API with task briefing endpoint for AI agents
- **Themes** -- Dark, Light, and Andromeda color schemes

## Quick Start

```bash
git clone https://github.com/ausbru87/sortie.git
cd sortie
npm install
npm run db:push
npm run db:seed
npm run dev
```

## Configuration

| Variable | Description | Default |
|----------|-------------|---------|
| `DATABASE_PATH` | Path to SQLite database file | `./data/sortie.db` |
| `HANGAR_URL` | URL to hangar instance (for resource links) | _(disabled)_ |

## Tech Stack

- **Framework**: SvelteKit 2 + Svelte 5 (runes)
- **Database**: SQLite (better-sqlite3) + Drizzle ORM
- **Language**: TypeScript (strict mode)
- **Build**: Vite + Node.js adapter

## License

MIT
