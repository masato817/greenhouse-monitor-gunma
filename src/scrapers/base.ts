import puppeteer, { Browser, Page } from 'puppeteer';
import * as fs from 'fs/promises';
import * as path from 'path';
import { ScraperConfig, EnvironmentData } from '../types';
import * as winston from 'winston';

export abstract class BaseScraper {
  /** デバッグ用スクリーンショットの保存先。.gitignore 対象 */
  private static readonly SCREENSHOT_DIR = 'screenshots';

  protected browser: Browser | null = null;
  protected page: Page | null = null;
  protected config: ScraperConfig;
  protected logger: winston.Logger;

  constructor(config: ScraperConfig, logger: winston.Logger) {
    this.config = config;
    this.logger = logger;
  }

  async initialize(): Promise<void> {
    this.logger.info('Initializing browser...');
    this.browser = await puppeteer.launch({
      // Puppeteer v22 以降は true が新ヘッドレスを指す（v23 で 'new' は削除された）
      headless: this.config.headless !== false,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });
    this.page = await this.browser.newPage();
    // Set viewport to a reasonable size
    await this.page.setViewport({ width: 1280, height: 800 });

    // 既定のUAには HeadlessChrome が含まれボット判定されるため、通常のWindows版Chromeを名乗る。
    // バージョンは同梱Chromeから取得し、Puppeteerを上げたときに自動で追従させる。
    const browserVersion = await this.browser.version(); // 例: "HeadlessChrome/148.0.7778.97"
    const chromeMajor = browserVersion.match(/Chrome\/(\d+)/)?.[1] ?? '148';
    await this.page.setUserAgent(
      `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor}.0.0.0 Safari/537.36`
    );
  }

  async close(): Promise<void> {
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
      this.page = null;
      this.logger.info('Browser closed.');
    }
  }

  /**
   * デバッグ用スクリーンショットを保存する。
   *
   * 保存に失敗しても例外を投げない。この関数は失敗時の catch 節から呼ばれるため、
   * ここで投げると呼び出し元が掴んでいた「本当の失敗原因」が上書きされ、
   * ログにはスクリーンショットの保存エラーだけが残ってしまう。
   * また screenshots/ は .gitignore 対象で clone 直後は存在しないため、毎回作成する。
   */
  protected async takeScreenshot(name: string): Promise<void> {
    if (!this.page) {
      return;
    }

    try {
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const filename = path.join(BaseScraper.SCREENSHOT_DIR, `${name}-${timestamp}.png`);
      await fs.mkdir(BaseScraper.SCREENSHOT_DIR, { recursive: true });
      await this.page.screenshot({ path: filename, fullPage: true });
      this.logger.info(`Screenshot saved: ${filename}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`スクリーンショット保存に失敗（処理は継続）: ${message}`);
    }
  }

  abstract scrape(): Promise<EnvironmentData[]>;
}
