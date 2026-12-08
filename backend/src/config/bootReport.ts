import { devOutboxEnabled, env, jobsInProcess, otpDevCodeEnabled } from './env';
import { logger } from './logger';

/**
 * A-022: every process says at boot which environment it runs in - loudly (a warning) when that is
 * not production, naming the development switches that are on - so a server started as
 * development by mistake is visible in the first lines of its log.
 */
export function environmentAtBoot(): { nodeEnv: string; developmentSwitches: string[] } {
  return {
    nodeEnv: env.NODE_ENV,
    developmentSwitches: [
      ...(devOutboxEnabled ? ['DEV_OUTBOX_ENABLED'] : []),
      ...(jobsInProcess ? ['JOBS_IN_PROCESS'] : []),
      ...(otpDevCodeEnabled ? ['OTP_DEV_CODE_ENABLED'] : []),
    ],
  };
}

export function logEnvironmentAtBoot(processName: string): void {
  const report = environmentAtBoot();

  if (report.nodeEnv === 'production') {
    logger.info({ process: processName, ...report }, `${processName}: NODE_ENV=production`);
    return;
  }

  logger.warn(
    { process: processName, ...report },
    `${processName}: NODE_ENV=${report.nodeEnv} - development behaviour is possible; never run this on the server`,
  );
}
