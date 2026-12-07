/**
 * Errors.
 *
 * `UnrecoverableError` is the processor's way to say "retrying will not
 * help": the job fails at once, whatever `attempts` says.
 *
 * Scripts cannot throw across the network in a useful way, so they return
 * negative codes and the client turns them into messages, as the original's
 * `finished-errors.ts` does.
 */
import { ErrorCode } from './scripts/includes.ts'

export class UnrecoverableError extends Error {
  constructor(message?: string) {
    super(message)
    this.name = 'UnrecoverableError'
  }
}

export function scriptError(code: number, jobId: string, command: string, state = 'active'): Error {
  switch (code) {
    case ErrorCode.JobNotExist:
      return new Error(`Missing key for job ${jobId}. ${command}`)
    case ErrorCode.JobLockNotExist:
      return new Error(`Missing lock for job ${jobId}. ${command}`)
    case ErrorCode.JobNotInState:
      return new Error(`Job ${jobId} is not in the ${state} state. ${command}`)
    case ErrorCode.JobPendingDependencies:
      return new Error(`Job ${jobId} has pending dependencies. ${command}`)
    case ErrorCode.ParentJobNotExist:
      return new Error(`Missing key for parent job of ${jobId}. ${command}`)
    case ErrorCode.JobLockMismatch:
      return new Error(`Lock mismatch for job ${jobId}. Cmd ${command} from ${state}`)
    default:
      return new Error(`Unknown code ${code} for job ${jobId}. ${command}`)
  }
}
