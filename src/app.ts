import cron from 'node-cron';
import { ProfinderScraper } from './scrapers/profinder';
import { ProfarmScraper } from './scrapers/profarm';
import { GoogleSheetsService } from './services/sheets';
import { AlertChecker } from './services/alert-checker';
import { DashboardGenerator } from './services/dashboard-generator';
import { GunmaDashboardGenerator } from './services/gunma-dashboard';
import { EnvironmentData } from './types';
import { logger, getEnv, resolveFarm, Farm } from './utils';
import dotenv from 'dotenv';

dotenv.config();

/**
 * 1回分の実行結果。
 *
 * main() は各工程を try/catch で握って最後まで走り切る設計（途中で失敗しても
 * スプレッドシートからの補完を試みるため）。そのままでは「全工程が失敗しても
 * 正常終了」に見えてしまうので、失敗をここへ集約し、呼び出し元が終了コードを決める。
 */
export interface RunResult {
  /** 実行を失敗とみなす問題。1件でもあれば終了コード 1 */
  fatal: string[];
  /** 記録のみ。実行自体は成功とみなす */
  warnings: string[];
  /** 書き出せたダッシュボードの枚数 */
  dashboardsWritten: number;
}

/** 例外からログ用のメッセージを取り出す */
function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * メイン処理：データ取得→保存→ダッシュボード生成→異常チェック
 */
async function main(): Promise<RunResult> {
  logger.info('=== 環境モニタリング開始 ===');

  const result: RunResult = { fatal: [], warnings: [], dashboardsWritten: 0 };
  const allData: EnvironmentData[] = [];

  // プロファインダーからデータ取得
  try {
    logger.info('プロファインダーからデータ取得中...');
    const profinderConfig = {
      url: getEnv('PROFINDER_URL', ''),
      username: getEnv('PROFINDER_USER', ''),
      password: getEnv('PROFINDER_PASS', ''),
    };
    const profinderScraper = new ProfinderScraper(profinderConfig, logger);
    const data = await profinderScraper.scrape();

    if (data.length > 0) {
      allData.push(...data);
      logger.info(`プロファインダー: ${data.length}件取得`);
    } else {
      logger.warn('プロファインダー: データ取得件数0');
      result.warnings.push('プロファインダーの取得件数が0件');
    }
  } catch (error) {
    const errorMessage = toMessage(error);
    logger.error(`プロファインダーエラー: ${errorMessage}`);
    result.warnings.push(`プロファインダー取得失敗: ${errorMessage}`);
  }

  // プロファームからデータ取得（1号棟=静岡サングレイス, env 未設定時スキップ）
  const profarmUrl = getEnv('PROFARM_URL', '');
  if (!profarmUrl) {
    logger.info('PROFARM_URL 未設定のためプロファームスクレイピングをスキップします（1号棟取得せず）');
    result.warnings.push('PROFARM_URL 未設定のため1号棟を取得していない');
  } else {
    try {
      logger.info('プロファームからデータ取得中...');
      const profarmConfig = {
        url: profarmUrl,
        username: getEnv('PROFARM_USER', ''),
        password: getEnv('PROFARM_PASS', ''),
      };
      const profarmScraper = new ProfarmScraper(profarmConfig, logger);
      const data = await profarmScraper.scrape();

      if (data.length > 0) {
        allData.push(...data);
        logger.info(`プロファーム: ${data.length}件取得`);
      } else {
        logger.warn('プロファーム: データ取得件数0');
        result.warnings.push('プロファームの取得件数が0件');
      }
    } catch (error) {
      const errorMessage = toMessage(error);
      logger.error(`プロファームエラー: ${errorMessage}`);
      result.warnings.push(`プロファーム取得失敗: ${errorMessage}`);
    }
  }

  // データが取得できなかった場合
  if (allData.length === 0) {
    logger.error('データが取得できませんでした。スプレッドシートからの補完を試みます。');
    // スクレイピングが1件も取れないのは本来の仕事をしていない状態なので致命扱い。
    // ただしここでは止めず、ダッシュボードを古いままにしないようSheetsからの補完を試みる。
    result.fatal.push('スクレイピングで1件もデータを取得できなかった');
  }

  // Google Sheetsに保存 & 最新データ取得 (農場別振分け)
  let shizuokaData: EnvironmentData[] = [];
  let gunmaData: EnvironmentData[] = [];
  let shizuokaHistory: EnvironmentData[] = [];
  let gunmaHistory: EnvironmentData[] = [];

  try {
    const sheetsService = new GoogleSheetsService();

    // 保存の失敗でダッシュボード更新まで巻き添えにしないよう、工程ごとに切り分ける。
    // 取得済みデータが記録されないのは変わらず致命扱いだが、画面の更新は続行する。
    try {
      await sheetsService.saveEnvironmentData(allData);
    } catch (error) {
      const errorMessage = toMessage(error);
      logger.error(`Sheetsへの保存に失敗: ${errorMessage}`);
      result.fatal.push(`Google Sheetsへの保存に失敗: ${errorMessage}`);
    }

    // 農場別に最新データを取得（ダッシュボード表示用）
    try {
      shizuokaData = await sheetsService.getLatestData('静岡');
      gunmaData = await sheetsService.getLatestData('群馬');
      logger.info(`ダッシュボード生成用データ: 静岡 ${shizuokaData.length}件, 群馬 ${gunmaData.length}件`);
    } catch (error) {
      const errorMessage = toMessage(error);
      logger.error(`Sheetsからの最新データ取得に失敗: ${errorMessage}`);
      result.warnings.push(`Sheetsからの最新データ取得失敗: ${errorMessage}`);
    }

    // 静岡用: 1週間分の履歴を取得（異常期間分析・潅水目安で利用）
    try {
      shizuokaHistory = await sheetsService.getRawHistoryData(10080, '静岡');
      logger.info(`静岡: ${shizuokaHistory.length}件の履歴を取得しました`);
    } catch (e) {
      logger.warn(`静岡履歴取得失敗（継続）: ${e}`);
      result.warnings.push(`静岡の履歴取得失敗: ${toMessage(e)}`);
    }

    // 群馬用: 1週間分の履歴を取得（異常期間分析・潅水目安で利用）
    try {
      gunmaHistory = await sheetsService.getRawHistoryData(10080, '群馬');
      logger.info(`群馬: ${gunmaHistory.length}件の履歴を取得しました`);
    } catch (e) {
      logger.warn(`群馬履歴取得失敗（継続）: ${e}`);
      result.warnings.push(`群馬の履歴取得失敗: ${toMessage(e)}`);
    }
  } catch (error) {
    // GoogleSheetsService の生成自体に失敗した状態（認証情報が無い等）。
    const errorMessage = toMessage(error);
    logger.error(`Sheets処理エラー: ${errorMessage}`);
    result.fatal.push(`Google Sheetsの処理に失敗: ${errorMessage}`);
  }

  // Sheetsから最新データを読めなかった農場は、いま取得したデータでダッシュボードを作る。
  // Sheetsが落ちていても画面だけは最新の値に保つための代替経路。
  for (const farm of ['静岡', '群馬'] as Farm[]) {
    const fromSheets = farm === '静岡' ? shizuokaData : gunmaData;
    if (fromSheets.length > 0) continue;

    const scraped = allData.filter(d => resolveFarm(d) === farm);
    if (scraped.length === 0) continue;

    if (farm === '静岡') {
      shizuokaData = scraped;
    } else {
      gunmaData = scraped;
    }
    logger.warn(`${farm}: Sheetsから最新データを読めないため、取得した${scraped.length}件でダッシュボードを生成します`);
    result.warnings.push(`${farm}はSheetsを経由せず取得データでダッシュボードを生成した`);
  }

  // 静岡ダッシュボード生成 (index.html): 既存のリッチ版
  try {
    if (shizuokaData.length > 0) {
      const shizuokaGen = new DashboardGenerator();
      await shizuokaGen.generate(shizuokaData, shizuokaHistory);
      result.dashboardsWritten += 1;
    } else {
      logger.warn('静岡データが0件のためindex.html生成をスキップ');
      result.warnings.push('静岡データ0件のためindex.htmlを更新していない');
    }
  } catch (error) {
    const errorMessage = toMessage(error);
    logger.error(`静岡ダッシュボード生成エラー: ${errorMessage}`);
    result.warnings.push(`静岡ダッシュボード生成失敗: ${errorMessage}`);
  }

  // 群馬ダッシュボード生成 (gunma.html): 静岡と同等のリッチ版
  try {
    if (gunmaData.length > 0) {
      const gunmaGen = new GunmaDashboardGenerator();
      await gunmaGen.generate(gunmaData, gunmaHistory);
      result.dashboardsWritten += 1;
    } else {
      logger.warn('群馬データが0件のためgunma.html生成をスキップ');
      result.warnings.push('群馬データ0件のためgunma.htmlを更新していない');
    }
  } catch (error) {
    const errorMessage = toMessage(error);
    logger.error(`群馬ダッシュボード生成エラー: ${errorMessage}`);
    result.warnings.push(`群馬ダッシュボード生成失敗: ${errorMessage}`);
  }

  // 片方だけ失敗しても、もう片方の更新は push させたいので致命扱いにしない。
  // 1枚も書けなかった場合だけ、画面が更新されない状態として致命扱いにする。
  if (result.dashboardsWritten === 0) {
    result.fatal.push('ダッシュボードを1枚も生成できなかった');
  }

  // 異常値チェック
  try {
    const alertChecker = new AlertChecker();
    await alertChecker.check(allData);
  } catch (error) {
    const errorMessage = toMessage(error);
    logger.error(`異常値チェックエラー: ${errorMessage}`);
    result.warnings.push(`異常値チェック失敗: ${errorMessage}`);
  }

  // 注: 外部への通知機能は持たない。検出した異常はログとスプレッドシートの
  // 「アラート履歴」に記録し、内容はダッシュボードで確認する。

  if (result.warnings.length > 0) {
    logger.warn(`警告 ${result.warnings.length}件: ${result.warnings.join(' / ')}`);
  }
  if (result.fatal.length > 0) {
    logger.error(`=== 環境モニタリング失敗 (${result.fatal.length}件) === ${result.fatal.join(' / ')}\n`);
  } else {
    logger.info(`=== 環境モニタリング完了 (ダッシュボード${result.dashboardsWritten}枚更新) ===\n`);
  }

  return result;
}

/**
 * main() を1回走らせ、失敗していればログに残す（スケジューラーモード用）
 */
function runOnce(label: string): void {
  main()
    .then(result => {
      if (result.fatal.length > 0) {
        logger.error(`${label}: 失敗 - ${result.fatal.join(' / ')}`);
      }
    })
    .catch(err => logger.error(`${label}: 想定外のエラー - ${toMessage(err)}`));
}

/**
 * 定期実行モード
 */
function startScheduler(): void {
  const intervalMinutes = parseInt(getEnv('SCRAPE_INTERVAL_MINUTES', '30'), 10);

  // cron式を生成（例: 30分間隔 → "*/30 * * * *"）
  const cronExpression = `*/${intervalMinutes} * * * *`;

  logger.info(`スケジューラー開始: ${intervalMinutes}分間隔で実行`);
  logger.info(`cron式: ${cronExpression}`);

  // 起動時に1回実行
  runOnce('初回実行');

  // 定期実行
  cron.schedule(cronExpression, () => runOnce('定期実行'));

  // 日次クリーンアップ（毎日 0:00）
  cron.schedule('0 0 * * *', async () => {
    logger.info('=== 日次クリーンアップ開始 ===');
    try {
      const sheetsService = new GoogleSheetsService();
      // 環境変数で保持日数を設定可能（デフォルト: 365日）
      const retentionDays = parseInt(getEnv('DATA_RETENTION_DAYS', '365'), 10);
      await sheetsService.deleteOldData(retentionDays);
    } catch (err) {
      logger.error(`日次クリーンアップエラー: ${err}`);
    }
    logger.info('=== 日次クリーンアップ完了 ===');
  });

  logger.info('定期実行を待機中...');
}

/**
 * コマンドライン引数の処理
 */
const args = process.argv.slice(2);

if (args.includes('--scrape')) {
  // 単発実行モード。
  // 失敗したときに終了コード 1 を返すことで、呼び出し元のバッチ／CIが
  // 「成功したのに中身が空」を取り違えずに検知できるようにする。
  main()
    .then(result => {
      if (result.fatal.length > 0) {
        process.exit(1);
      }
      process.exit(0);
    })
    .catch(err => {
      logger.error(`実行エラー: ${toMessage(err)}`);
      process.exit(1);
    });
} else if (args.includes('--init')) {
  // シート初期化モード
  const sheetsService = new GoogleSheetsService();
  sheetsService
    .initializeSheets()
    .then(() => {
      logger.info('シート初期化完了');
      process.exit(0);
    })
    .catch(err => {
      logger.error(`初期化エラー: ${err}`);
      process.exit(1);
    });
} else {
  // デフォルト: スケジューラーモード
  startScheduler();
}
