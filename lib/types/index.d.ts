/**
 * dsh-task-orchestrator host plugin.
 * Codex-style task orchestration: durable scheduled automatic tasks that run
 * as fresh DSH agent sessions.
 */
export declare const name = 'task-orchestrator'
export declare const inject: string[]
export declare function apply(ctx: any, config?: any): void
