// Понятный текст ошибок открытия канала SSH (отдельно от session.ts — без зависимости от ssh2).
/**
 * «Channel open failure: open failed» — сервер не дал открыть ещё один канал в этом подключении.
 * У OpenSSH это лимит MaxSessions (по умолчанию 10 каналов: терминал, SFTP, команды).
 */
export function explainChannelError(err: Error): Error {
  if (!/channel open failure/i.test(err.message)) return err;
  return new Error(
    'Сервер отказал в новом канале SSH («open failed»). Обычно это лимит одновременных каналов на одно подключение — MaxSessions в /etc/ssh/sshd_config (по умолчанию 10). Закройте лишние окна SFTP и вкладки этого сервера или переподключитесь.'
  );
}

