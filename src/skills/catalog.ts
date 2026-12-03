// ════════════════════════════════════════════════════════════════════════════════
// src/skills/catalog.ts — Client-safe catalog of Creater tools & starter templates
// ════════════════════════════════════════════════════════════════════════════════

export interface SkillToolSpec {
  id: string;
  category: "system" | "filesystem" | "shell" | "web" | "productivity" | "developer" | "ai";
  label: string;
  description: string;
  exampleStep: string;
  defaultArgs: string;
}

export interface StarterSkillTemplate {
  name: string;
  category: string;
  description: string;
  triggers: string[];
  steps: string[];
}

export const SKILL_TOOL_CATALOG: SkillToolSpec[] = [
  {
    id: "system.info",
    category: "system",
    label: "System Health Info",
    description: "Read live CPU, RAM, disk, and battery metrics",
    exampleStep: "system.info({})",
    defaultArgs: "{}",
  },
  {
    id: "system.process_list",
    category: "system",
    label: "Top Processes",
    description: "List top running processes on your laptop",
    exampleStep: 'system.process_list({ "top_n": 8 })',
    defaultArgs: '{ "top_n": 8 }',
  },
  {
    id: "system.open_app",
    category: "system",
    label: "Launch Desktop App",
    description: "Open a Windows application (e.g., chrome, code, notepad, spotify)",
    exampleStep: 'system.open_app({ "app": "notepad" })',
    defaultArgs: '{ "app": "notepad" }',
  },
  {
    id: "system.screenshot",
    category: "system",
    label: "Capture Screenshot",
    description: "Take a desktop screenshot and save it locally",
    exampleStep: "system.screenshot({})",
    defaultArgs: "{}",
  },
  {
    id: "system.notify",
    category: "system",
    label: "Send Desktop Notification",
    description: "Trigger a native Windows toast notification",
    exampleStep: 'system.notify({ "title": "Creater AI", "message": "Skill completed!" })',
    defaultArgs: '{ "title": "Creater AI", "message": "Skill completed!" }',
  },
  {
    id: "system.volume",
    category: "system",
    label: "Adjust System Volume",
    description: "Change speaker volume (up, down, mute, unmute, set)",
    exampleStep: 'system.volume({ "direction": "set", "value": 40 })',
    defaultArgs: '{ "direction": "up", "value": 10 }',
  },
  {
    id: "fs.list_directory",
    category: "filesystem",
    label: "List Directory",
    description: "List files and folders inside a directory path",
    exampleStep: 'fs.list_directory({ "path": "./" })',
    defaultArgs: '{ "path": "./" }',
  },
  {
    id: "fs.read_file",
    category: "filesystem",
    label: "Read File",
    description: "Read contents of a local text or code file",
    exampleStep: 'fs.read_file({ "path": "package.json" })',
    defaultArgs: '{ "path": "package.json" }',
  },
  {
    id: "fs.search_files",
    category: "filesystem",
    label: "Search Files",
    description: "Find files matching a keyword inside a folder",
    exampleStep: 'fs.search_files({ "query": "skill", "base_dir": "./src" })',
    defaultArgs: '{ "query": "skill", "base_dir": "./src" }',
  },
  {
    id: "shell.execute",
    category: "shell",
    label: "Run Shell Command",
    description: "Run a safe terminal command and return output",
    exampleStep: 'shell.execute({ "command": "node -v" })',
    defaultArgs: '{ "command": "node -v" }',
  },
  {
    id: "git.status",
    category: "developer",
    label: "Git Status",
    description: "Check modified, staged, and untracked files in a repo",
    exampleStep: 'git.status({ "cwd": "./" })',
    defaultArgs: '{ "cwd": "./" }',
  },
  {
    id: "editor.open_file",
    category: "developer",
    label: "Open in VS Code",
    description: "Open a file directly inside VS Code",
    exampleStep: 'editor.open_file({ "path": "./README.md" })',
    defaultArgs: '{ "path": "./README.md" }',
  },
  {
    id: "web.search",
    category: "web",
    label: "Web Search",
    description: "Search the web and return structured top results",
    exampleStep: 'web.search({ "query": "latest AI news", "maxResults": 5 })',
    defaultArgs: '{ "query": "latest AI news", "maxResults": 5 }',
  },
  {
    id: "browser.navigate",
    category: "web",
    label: "Open URL in Browser",
    description: "Navigate the managed browser to a specific website",
    exampleStep: 'browser.navigate({ "url": "https://github.com" })',
    defaultArgs: '{ "url": "https://github.com" }',
  },
  {
    id: "computer.play_youtube",
    category: "web",
    label: "Play YouTube",
    description: "Search and play a video or song on YouTube",
    exampleStep: 'computer.play_youtube({ "query": "lofi coding beats", "action": "play" })',
    defaultArgs: '{ "query": "lofi coding beats", "action": "play" }',
  },
  {
    id: "reminder.list",
    category: "productivity",
    label: "List Active Reminders",
    description: "Fetch all active reminders and scheduled notifications",
    exampleStep: "reminder.list({})",
    defaultArgs: "{}",
  },
  {
    id: "reminder.create",
    category: "productivity",
    label: "Create Reminder",
    description: "Schedule a reminder with natural language time",
    exampleStep: 'reminder.create({ "title": "Take a short break", "timeInput": "in 30 minutes" })',
    defaultArgs: '{ "title": "Take a short break", "timeInput": "in 30 minutes" }',
  },
  {
    id: "prompt",
    category: "ai",
    label: "AI Prompt / Natural Task",
    description: "Run any natural-language instruction through Creater AI supervisor",
    exampleStep: "prompt: Give me a quick 3-bullet productivity focus plan for today",
    defaultArgs: "Give me a quick 3-bullet productivity focus plan for today",
  },
];

export const STARTER_SKILL_TEMPLATES: StarterSkillTemplate[] = [
  {
    name: "System Health Check",
    category: "system",
    description: "Checks CPU, RAM, battery health and top active processes on your laptop.",
    triggers: ["system health check", "pc health", "check my laptop"],
    steps: [
      "system.info({})",
      'system.process_list({ "top_n": 6 })',
    ],
  },
  {
    name: "Workspace Git Pulse",
    category: "developer",
    description: "Checks current git status and lists workspace files for a fast dev standup.",
    triggers: ["workspace pulse", "git pulse", "check project status"],
    steps: [
      'git.status({ "cwd": "./" })',
      'fs.list_directory({ "path": "./src" })',
    ],
  },
  {
    name: "Focus Coding Mode",
    category: "productivity",
    description: "Checks active reminders and plays lo-fi focus music on YouTube.",
    triggers: ["focus mode", "coding mode", "start focus session"],
    steps: [
      "reminder.list({})",
      'computer.play_youtube({ "query": "lofi hip hop beats to code to", "action": "play" })',
      'system.notify({ "title": "Focus Mode Active", "message": "Time to ship! Lo-fi is playing." })',
    ],
  },
  {
    name: "AI Tech Digest",
    category: "web",
    description: "Searches latest AI breakthroughs on the web and summarizes them for you.",
    triggers: ["ai digest", "daily ai news", "tech briefing"],
    steps: [
      'web.search({ "query": "top AI developer news today", "maxResults": 5 })',
      "prompt: Summarize the most important AI developer trends in 4 crisp Hinglish bullets",
    ],
  },
];
