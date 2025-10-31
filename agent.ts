import 'dotenv/config';
import { StateGraph, MessagesAnnotation } from '@langchain/langgraph';
import { ToolNode } from '@langchain/langgraph/prebuilt';
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { Octokit } from "octokit";
import { execSync } from "child_process";
import path from "path";
import fs from "fs";
import * as ts from "typescript";
import { exec } from "child_process";
import { promisify } from "util";
import * as os from "os";



if (!process.env.GITHUB_TOKEN) 
  console.warn('GITHUB_TOKEN not set; GitHub calls may fail');


// Starting: TOOL#1 Git Analysis Tool
const GitAnalysisInputSchema = z.object
  ({
    owner: z.string(),
    repo: z.string(),
    prNumber: z.number().optional(),
    commitSha: z.string().optional(),
    authToken: z.string().optional(),
  })


type GitAnalysisInput = z.infer<typeof GitAnalysisInputSchema>;

function createOctokit(authToken?: string) {
  const token = authToken || process.env.GITHUB_TOKEN;
  return new Octokit({ auth: token });
}

async function analyzePullRequest(octokit: Octokit, owner: string, repo: string, prNumber: number) {
  const { data: pr } = await octokit.rest.pulls.get({ owner, repo, pull_number: prNumber });
  const { data: files } = await octokit.rest.pulls.listFiles({ owner, repo, pull_number: prNumber, per_page: 100 });

  const changedFiles = files.map((file) => file.filename);
  const filesChanged = pr.changed_files ?? changedFiles.length;
  const linesAdded = pr.additions ?? files.reduce((acc, f: any) => acc + (f.additions || 0), 0);
  const linesRemoved = pr.deletions ?? files.reduce((acc, f: any) => acc + (f.deletions || 0), 0);

  const net = linesAdded - linesRemoved;
  const changeType = net > 0 ? "addition" : net < 0 ? "deletion" : "modification";
  const diffSummary = `${filesChanged} file${filesChanged === 1 ? "" : "s"} changed: +${linesAdded} -${linesRemoved} (net ${changeType})`;

  return {
    mode: "pull_request" as const,
    prInfo: {
      id: pr.id,
      number: pr.number,
      title: pr.title,
      description: pr.body || "",
      author: pr.user?.login || "unknown",
      filesChanged,
      linesAdded,
      linesRemoved,
    },
    changedFiles,
    diffSummary,
  };
}

async function analyzeCommit(octokit: Octokit, owner: string, repo: string, commitSha: string) {
  const { data: commit } = await octokit.rest.repos.getCommit({ owner, repo, ref: commitSha });

  const files = (commit.files || []) as Array<{
    filename: string;
    additions?: number;
    deletions?: number;
  }>;
  const changedFiles = files.map((f) => f.filename);
  const filesChanged = changedFiles.length;
  const linesAdded = files.reduce((acc, f) => acc + (f.additions || 0), 0);
  const linesRemoved = files.reduce((acc, f) => acc + (f.deletions || 0), 0);

  const net = linesAdded - linesRemoved;
  const changeType = net > 0 ? "addition" : net < 0 ? "deletion" : "modification";
  const diffSummary = `${filesChanged} file${filesChanged === 1 ? "" : "s"} changed: +${linesAdded} -${linesRemoved} (net ${changeType})`;

  return {
    mode: "commit" as const,
    commitInfo: {
      sha: commit.sha,
      author: commit.author?.login || commit.commit?.author?.name || "unknown",
      message: commit.commit?.message || "",
      filesChanged,
      linesAdded,
      linesRemoved,
    },
    changedFiles,
    diffSummary,
  };
}

const gitAnalysisTool = tool(async (input: GitAnalysisInput) => {
  const { owner, repo, prNumber, commitSha, authToken } = input;

  const octokit = createOctokit(authToken);

  if (prNumber) {
    return await analyzePullRequest(octokit, owner, repo, prNumber);
  }

  return await analyzeCommit(octokit, owner, repo, commitSha!);
}, {
  name: "analyze_git_changes",
  description: "Analyze a GitHub pull request or commit: returns changed files and a diff summary.",
  schema: GitAnalysisInputSchema,
});
// Ending: TOOL#1 Git Analysis Tool




// Starting: TOOL#2 ESLint Tool


interface LintIssue {
  severity: "error" | "warning" | "info";
  rule: string;
  message: string;
  file: string;
  line: number;
  column: number;
  fixable: boolean;
}

interface ESLintResult {
  issues: LintIssue[];
  fixableCount: number;
  totalIssues: number;
}

const ESLintInputSchema = z.object
({
  files: z.array(z.string()),
  configPath: z.string().optional(),
  fix: z.boolean().optional().default(false),
  maxWarnings: z.number().int().optional(),
  rules: z.array(z.string()).optional()
});

function filterLintableFiles(files: string[]): string[] {
  const lintableExtensions = [".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs"];

  return files.filter((file) => 
    {
      const abs = path.isAbsolute(file) ? file : path.join(process.cwd(), file);
      if (!fs.existsSync(abs)) 
      {
        console.log(`File not found: ${file}`);
        return false;
      }

      const ext = path.extname(file);
      if (!lintableExtensions.includes(ext)) 
      {
        console.log(`Skipping non-lintable file: ${file}`);
        return false;
      }
      return true;
    });
}

function buildEslintCommand(opts: {
  files: string[];
  configPath?: string;
  fix?: boolean;
  maxWarnings?: number;
  rules?: string[];
}): string {
  const parts: string[] = ["npx", "--yes", "eslint"];
 
  parts.push("-f", "json");
  if (opts.fix) parts.push("--fix");
  if (typeof opts.maxWarnings === "number") {
    parts.push("--max-warnings", String(opts.maxWarnings));
  }
  if (opts.configPath) {
    parts.push("--config", opts.configPath);
  }
  if (opts.rules && opts.rules.length) {
    for (const r of opts.rules) {
      parts.push("--rule", r);
    }
  }

  parts.push(...opts.files);
  return parts.join(" ");
}


function parseEslintJson(stdout: string): any[] 
{

  const trimmed = stdout.trim();
  if (trimmed.startsWith("[")) 
    {
      return JSON.parse(trimmed);
    }
  const start = trimmed.indexOf("[");
  const end = trimmed.lastIndexOf("]");
 
  if (start >= 0 && end > start) 
    {
      const slice = trimmed.slice(start, end + 1);
      return JSON.parse(slice);
    }

  return [];
}

function formatLintIssues(eslintResults: any[]): LintIssue[] 
{
  const issues: LintIssue[] = [];
  for (const result of eslintResults) {
    if (result && Array.isArray(result.messages)) {
      for (const message of result.messages) {
        issues.push({
          severity:
            message.severity === 2 ? "error" : message.severity === 1 ? "warning" : "info",
          rule: message.ruleId || "unknown",
          message: message.message || "",
          file: result.filePath || result.file || "unknown",
          line: message.line || 0,
          column: message.column || 0,
          fixable: Boolean(message.fix),
        });
      }
    }
  }
  return issues;
}

async function runESLint(opts: {
  files: string[];
  configPath?: string;
  fix?: boolean;
  maxWarnings?: number;
  rules?: string[];
}): Promise<any[]> {
  if (!opts.files.length) return [];

  // Prefer eslint CLI; if not installed, user can install devDependency or rely on npx to fetch
  const cmd = buildEslintCommand(opts);
  console.log(`Running: ${cmd}`);
  try {
    const stdout = execSync(cmd, { encoding: "utf8", cwd: process.cwd() });
    return parseEslintJson(stdout);
  } catch (error: any) {
    if (error && typeof error.stdout === "string") {
      try {
        return parseEslintJson(error.stdout);
      } catch {}
    }
    console.error("ESLint execution failed:", error?.message || String(error));
    return [];
  }
}

const eslintStandaloneTool = tool(async (input) => {
  const { files, configPath, fix, maxWarnings, rules } = input;

  const lintableFiles = filterLintableFiles(files);
  if (!lintableFiles.length) {
    return { issues: [], fixableCount: 0, totalIssues: 0 } as ESLintResult;
  }

  const raw = await runESLint({ files: lintableFiles, configPath, fix, maxWarnings, rules });
  const issues = formatLintIssues(raw);
  const result: ESLintResult = {
    issues,
    fixableCount: issues.filter((i) => i.fixable).length,
    totalIssues: issues.length,
  };
  return result;
}, {
  name: "run_eslint",
  description:
    "Run ESLint on specified files using project config if present. Accepts optional configPath, rules, fix, and maxWarnings.",
  schema: ESLintInputSchema,
});
// Ending: TOOL#2 ESLint Tool








// Starting: TOOL#3 AST Analysis Tool

const ASTAnalysisInputSchema = z.object({
  files: z.array(z.string()),
  rootDir: z.string().optional(),
  ignoreMissing: z.boolean().optional().default(true)
});

type ASTInput = z.infer<typeof ASTAnalysisInputSchema>;

interface FunctionAnalysis {
  name: string;
  complexity: number;
  line: number;
  parameters: number;
  isAsync: boolean;
}

interface FileStructure {
  file: string;
  language: string;
  lines: number;
  functions: FunctionAnalysis[];
  classes: number;
  imports: number;
  exports: number;
  totalComplexity: number;
  maxComplexity: number;
  issues: string[];
}

interface ASTResult {
  analyzedFiles: FileStructure[];
  summary: {
    totalFiles: number;
    totalFunctions: number;
    totalLines: number;
    avgComplexity: number;
    maxComplexity: number;
    highComplexityFunctions: number;
  };
  recommendations: string[];
}

const SUPPORTED_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);


function resolveFiles(files: string[], rootDir?: string, ignoreMissing = true): string[] 
{
  const base = rootDir ? path.resolve(rootDir) : process.cwd();
  const out: string[] = [];
  
  for (const file of files) 
  {
    const abs = path.isAbsolute(file) ? file : path.join(base, file);
    const ext = path.extname(abs);
    
    if (!SUPPORTED_EXT.has(ext)) 
    {
      continue;
    }

    if (!fs.existsSync(abs)) 
    {
      if (!ignoreMissing) throw new Error(`File not found: ${abs}`);
      continue;
    }
    out.push(abs);
  }

  return out;
}


function languageFor(filePath: string): string 
{
  const ext = path.extname(filePath);
  return ext === ".ts" || ext === ".tsx" ? "typescript" : "javascript";
}


function calcComplexity(node: ts.Node): number 
{
  let complexity = 1;
  function visit(n: ts.Node) 
  {
    if 
    ( ts.isIfStatement(n) || ts.isWhileStatement(n) || ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n) || ts.isSwitchStatement(n) || ts.isConditionalExpression(n) || ts.isCatchClause(n)
    ) {
      complexity++;
    }
    ts.forEachChild(n, visit);
  }
  ts.forEachChild(node, visit);
  return complexity;
}

function analyzeOne(filePath: string): FileStructure 
{
  const content = fs.readFileSync(filePath, "utf8");
  const source = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);

  const structure: FileStructure = 
  {
    file: filePath,
    language: languageFor(filePath),
    lines: content.split("\n").length,
    functions: [],
    classes: 0,
    imports: 0,
    exports: 0,
    totalComplexity: 0,
    maxComplexity: 0,
    issues: [],
  };

  function visit(node: ts.Node) 
  {
    switch (node.kind) 
    {
      case ts.SyntaxKind.FunctionDeclaration: 
      {
        const fn = node as ts.FunctionDeclaration;
        const c = calcComplexity(node);
        structure.functions.push({
          name: fn.name?.text || "anonymous",
          complexity: c,
          line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          parameters: fn.parameters.length,
          isAsync: !!fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword),
        });
        structure.totalComplexity += c;
        structure.maxComplexity = Math.max(structure.maxComplexity, c);
        break;
      }
      case ts.SyntaxKind.ArrowFunction: 
      {
        const fn = node as ts.ArrowFunction;
        const c = calcComplexity(node);
        structure.functions.push({
          name: "arrow function",
          complexity: c,
          line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          parameters: fn.parameters.length,
          isAsync: !!fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword),
        });
        structure.totalComplexity += c;
        structure.maxComplexity = Math.max(structure.maxComplexity, c);
        break;
      }
      case ts.SyntaxKind.MethodDeclaration: 
      {
        const fn = node as ts.MethodDeclaration;
        const c = calcComplexity(node);
        structure.functions.push({
          name: (fn.name as any)?.getText?.(source) || "method",
          complexity: c,
          line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          parameters: fn.parameters.length,
          isAsync: !!fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword),
        });
        structure.totalComplexity += c;
        structure.maxComplexity = Math.max(structure.maxComplexity, c);
        break;
      }
      case ts.SyntaxKind.ClassDeclaration:
        structure.classes++;
        break;
      case ts.SyntaxKind.ImportDeclaration:
        structure.imports++;
        break;
      case ts.SyntaxKind.ExportDeclaration:
      case ts.SyntaxKind.ExportAssignment:
        structure.exports++;
        break;
    }
    ts.forEachChild(node, visit);
  }
  visit(source);

  if (structure.maxComplexity > 15) 
  {
    structure.issues.push(`Very high complexity function (${structure.maxComplexity})`);
  } 

  else if (structure.maxComplexity > 10) 
  {
    structure.issues.push(`High complexity function (${structure.maxComplexity})`);
  }

  if (structure.lines > 1000) 
  {
    structure.issues.push(`Very large file (${structure.lines} lines)`);
  } 

  else if (structure.lines > 500) 
  {
    structure.issues.push(`Large file (${structure.lines} lines)`);
  }

  return structure;
}

const astAnalysisTool = tool(async (input: ASTInput) => {
  const { files, rootDir, ignoreMissing } = input;
  const absFiles = resolveFiles(files, rootDir, ignoreMissing);

  if (!absFiles.length) 
  {
    const empty: ASTResult = 
    {
      analyzedFiles: [],
      summary: 
      {
        totalFiles: 0,
        totalFunctions: 0,
        totalLines: 0,
        avgComplexity: 0,
        maxComplexity: 0,
        highComplexityFunctions: 0,
      },
      recommendations: [],
    };
    return empty;
  }

  const result: ASTResult = 
  {
    analyzedFiles: [],
    summary: 
    {
      totalFiles: 0,
      totalFunctions: 0,
      totalLines: 0,
      avgComplexity: 0,
      maxComplexity: 0,
      highComplexityFunctions: 0,
    },
    recommendations: [],
  };

  for (const f of absFiles) 
  {
    try 
    {
      const s = analyzeOne(f);
      result.analyzedFiles.push(s);
      result.summary.totalFiles++;
      result.summary.totalFunctions += s.functions.length;
      result.summary.totalLines += s.lines;
      result.summary.maxComplexity = Math.max(result.summary.maxComplexity, s.maxComplexity);
      result.summary.highComplexityFunctions += s.functions.filter((fn) => fn.complexity > 10).length;
    } 

    catch (e) 
    {
      // continue others
      // optional: push to recommendations/logs
    }
  }

  if (result.summary.totalFunctions > 0) 
  {
    const totalComplexity = result.analyzedFiles.reduce((acc, f) => acc + f.totalComplexity, 0);
    result.summary.avgComplexity = totalComplexity / result.summary.totalFunctions;
  }

  const veryLarge = result.analyzedFiles.filter((f) => f.lines > 1000).length;
  const large = result.analyzedFiles.filter((f) => f.lines > 500 && f.lines <= 1000).length;

  if (veryLarge > 0) result.recommendations.push(`${veryLarge} files exceed 1000 lines - split immediately`);

  if (large > 0) result.recommendations.push(`${large} files are over 500 lines - consider splitting`);

  if (result.summary.highComplexityFunctions > 0) result.recommendations.push(`${result.summary.highComplexityFunctions} functions exceed complexity > 10`);

  if (result.summary.avgComplexity > 5) result.recommendations.push(`Average complexity ${result.summary.avgComplexity.toFixed(1)} - consider simplifying`);

  return result;
}, 
{
  name: "analyze_code_structure",
  description: "Analyze JS/TS files for functions, cyclomatic complexity, classes, imports/exports, and size. Accepts optional rootDir.",
  schema: ASTAnalysisInputSchema,
});

//Ending: TOOL#3 AST Analysis Tool









//Starting: TOOL#4 Security Analysis Tool

const execAsync = promisify(exec);

const SecurityScanInputSchema = z.object({
  owner: z.string().describe("Repository owner"),
  repo: z.string().describe("Repository name"),
  prNumber: z.number().describe("Pull request number"),
  authToken: z.string().optional().describe("GitHub token; falls back to process.env.GITHUB_TOKEN"),
});

type SecurityScanInput = z.infer<typeof SecurityScanInputSchema>;

interface NpmAuditVulnerability {
  name: string;
  severity: "critical" | "high" | "moderate" | "low" | "info";
  title: string;
  url?: string;
  range: string;
  fixAvailable?: boolean;
}

interface SecurityScanResult {
  totalVulnerabilities: number;
  vulnerabilitiesBySeverity: {
    critical: number;
    high: number;
    moderate: number;
    low: number;
    info: number;
  };
  vulnerabilities: NpmAuditVulnerability[];
  scannedFiles: string[];
  hasPackageJson: boolean;
  error?: string;
}


async function downloadPackageFiles(owner: string, repo: string, prNumber: number, token?: string): Promise<{packageJsonPath: string | null, packageLockPath: string | null, tempDir: string, scannedFiles: string[]}> {
  const octokit = createOctokit(token);

  const tempDir = path.join(os.tmpdir(), `security-scan-${Date.now()}`);
  fs.mkdirSync(tempDir, { recursive: true });

  let packageJsonPath: string | null = null;
  let packageLockPath: string | null = null;
  const scannedFiles: string[] = [];

  try {
    const { data: prFiles } = await octokit.rest.pulls.listFiles({
      owner,
      repo,
      pull_number: prNumber,
      per_page: 100,
    });

    const packageJson = prFiles.find((file) => file.filename === "package.json" || file.filename.endsWith("/package.json"));
    const packageLock = prFiles.find((file) => file.filename === "package-lock.json" || file.filename.endsWith("/package-lock.json"));

    if (packageJson) {
      try {
        const { data: packageJsonContent } = await octokit.rest.repos.getContent({
          owner,
          repo,
          path: packageJson.filename,
          ref: `pull/${prNumber}/head`,
        });
        if ("content" in packageJsonContent) {
          const content = Buffer.from(packageJsonContent.content, "base64").toString("utf-8");
          packageJsonPath = path.join(tempDir, "package.json");
          fs.writeFileSync(packageJsonPath, content);
          scannedFiles.push(packageJson.filename);
        }
      } catch (e) {
        // ignore, best-effort
      }
    }

    if (packageLock) {
      try {
        const { data: packageLockContent } = await octokit.rest.repos.getContent({
          owner,
          repo,
          path: packageLock.filename,
          ref: `pull/${prNumber}/head`,
        });
        if ("content" in packageLockContent) {
          const content = Buffer.from(packageLockContent.content, "base64").toString("utf-8");
          packageLockPath = path.join(tempDir, "package-lock.json");
          fs.writeFileSync(packageLockPath, content);
          scannedFiles.push(packageLock.filename);
        }
      } catch (e) {
        // ignore, best-effort
      }
    }
  } catch (e) {
    // ignore; result will reflect absence
  }

  return { packageJsonPath, packageLockPath, tempDir, scannedFiles };
}

async function runNpmAudit(packageDir: string): Promise<NpmAuditVulnerability[]> {
  try {
    const cmd = "npm audit --json";
    const { stdout } = await execAsync(cmd, { cwd: packageDir, timeout: 30000 });
    return parseAudit(stdout);
  } catch (error: any) {
    if (typeof error?.stdout === "string") {
      try {
        return parseAudit(error.stdout);
      } catch {}
    }

    return [];
  }
}

function parseAudit(jsonStr: string): NpmAuditVulnerability[] {
  const audit = JSON.parse(jsonStr);
  const vulns: NpmAuditVulnerability[] = [];


  if (audit && audit.vulnerabilities && typeof audit.vulnerabilities === "object") {
    for (const [pkg, data] of Object.entries<any>(audit.vulnerabilities)) {
      const v = data as any;
      if (v?.severity && (v.title || v.name)) {
        vulns.push({
          name: (v.name as string) || (pkg as string),
          severity: v.severity,
          title: v.title || v.name,
          url: v.url || v.more_info_url,
          range: v.range || "unknown",
          fixAvailable: Boolean(v.fixAvailable),
        });
      }
    }
  }

  // Some npm versions return advisories list; attempt to normalize
  if (Array.isArray(audit?.advisories)) {
    for (const adv of audit.advisories) {
      if (adv?.severity && adv?.module_name) {
        vulns.push({
          name: adv.module_name,
          severity: adv.severity,
          title: adv.title || adv.module_name,
          url: adv.url,
          range: adv.vulnerable_versions || "unknown",
          fixAvailable: Boolean(adv.fix_available),
        });
      }
    }
  }

  return vulns;
}

function summarize(vulnerabilities: NpmAuditVulnerability[]): SecurityScanResult {
  const counts = { critical: 0, high: 0, moderate: 0, low: 0, info: 0 } as const;
  const tally: any = { ...counts };
  for (const v of vulnerabilities) {
    const sev = (v.severity || "info").toLowerCase();
    if (sev in tally) tally[sev]++;
  }
  return {
    totalVulnerabilities: vulnerabilities.length,
    vulnerabilitiesBySeverity: tally,
    vulnerabilities,
    scannedFiles: [],
    hasPackageJson: false,
  };
}

function cleanup(dir: string) {
  try { if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

const securityScanTool = tool(async (input: SecurityScanInput) => {
  const { owner, repo, prNumber, authToken } = input;

  const { packageJsonPath, packageLockPath, tempDir, scannedFiles } = await downloadPackageFiles(owner, repo, prNumber, authToken);

  const base: SecurityScanResult = {
    totalVulnerabilities: 0,
    vulnerabilitiesBySeverity: { critical: 0, high: 0, moderate: 0, low: 0, info: 0 },
    vulnerabilities: [],
    scannedFiles,
    hasPackageJson: Boolean(packageJsonPath),
  };

  if (!packageJsonPath) {
    cleanup(tempDir);
    return { ...base, error: "No package.json found in PR diff" };
  }

  try {
    const vulns = await runNpmAudit(tempDir);
    const result = summarize(vulns);
    cleanup(tempDir);
    return { ...result, scannedFiles, hasPackageJson: true };
  } catch (e: any) {
    cleanup(tempDir);
    return { ...base, error: e?.message || String(e) };
  }
}, {
  name: "security_scan_pr_packages",
  description: "Download package.json/package-lock.json from a PR and run 'npm audit' to summarize vulnerabilities.",
  schema: SecurityScanInputSchema,
});

//Ending: TOOL#4 Security Analysis Tool






// Example Tools
/*
const getCurrentDateTime = tool(
  async () => {
    const now = new Date();
    const result = `Current date and time in UTC: ${now.toISOString()}`;
    return result;
  },
  {
    name: 'getCurrentDateTime',
    description: 'Returns the current date and time in UTC.',
    schema: z.object({}),
  }
);


const multiply = tool(
  ({ a, b }: { a: number; b: number }): number => {
    
    const result = a * b;
    return result;
  },
  {
    name: "multiply",
    description: "Multiply two numbers",
    schema: z.object({
      a: z.number(),
      b: z.number(),
    }),
  }
);
*/



const tools = [gitAnalysisTool, eslintStandaloneTool,astAnalysisTool, securityScanTool];
const toolNode = new ToolNode(tools);

const model = new ChatGoogleGenerativeAI({
  apiKey: process.env.GEMINI_API_KEY,
  model: 'gemini-2.5-flash-lite',
  temperature: 0.3,
}).bindTools(tools);


function shouldContinue({ messages }: typeof MessagesAnnotation.State) {
  const lastMessage = messages[messages.length - 1] as AIMessage;

  if (lastMessage.tool_calls?.length) {
    return 'tools';
  }

  return '__end__';
}


async function callModel(state: typeof MessagesAnnotation.State) {
  const response = await model.invoke(state.messages);
  return { messages: [response] };
}


const workflow = new StateGraph(MessagesAnnotation)
  .addNode('agent', callModel)
  .addEdge('__start__', 'agent')
  .addNode('tools', toolNode)
  .addEdge('tools', 'agent')
  .addConditionalEdges('agent', shouldContinue);


const codeReviewAgent = workflow.compile();

const prompt = 'Analyze the pull request number 2 in the repository "bit-legion/LSTM-Based-Movie-Recommendation-System" owned by "bit-legion" on GitHub. After fetching the changed files, run ESLint on the changed JavaScript and TypeScript files and summarize any issues found. Perform an AST analysis on the same files to report on function complexity and file size.';
console.log(`Running agent with prompt: ${prompt}`);


(async () => {
  const response = await codeReviewAgent.invoke({
    messages: [new HumanMessage(prompt)],
  });

  const prompt_response = response.messages;
  console.log('Agent response:', prompt_response);
})().catch((err) => {
  console.error('Agent run failed:', err);
  process.exit(1);
});

// const prompt_response = response.messages.at(-1)?.content;
// console.log('Agent response:', prompt_response);
