import { ComponentHTML } from '../types/storybook.js';
import { getSharedStorybookClient } from '../utils/shared-client.js';
import { isDocsEntry } from '../utils/story-mapper.js';
import { filterStorybookStyles } from '../utils/html-css-parser.js';
import { getEnvironmentTimeout, OPERATION_TIMEOUTS } from '../utils/timeout-constants.js';

export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface Job {
  id: string;
  status: JobStatus;
  toolName: string;
  input: any;
  result?: any;
  error?: string;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
}

export interface JobResult {
  job_id: string;
  status: JobStatus;
  result?: any;
  error?: string;
  created_at: number;
  started_at?: number;
  completed_at?: number;
}

class JobQueue {
  private jobs: Map<string, Job> = new Map();
  private queue: string[] = [];
  private processing: Set<string> = new Set();
  private maxConcurrent = 2;
  private processorInterval: NodeJS.Timeout | null = null;
  private cleanupInterval: NodeJS.Timeout | null = null;

  /**
   * Generate unique job ID
   */
  private generateJobId(): string {
    return `job_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  /**
   * Enqueue a new job
   */
  enqueue(toolName: string, input: any): string {
    const jobId = this.generateJobId();
    const job: Job = {
      id: jobId,
      status: 'queued',
      toolName,
      input,
      createdAt: Date.now(),
    };

    this.jobs.set(jobId, job);
    this.queue.push(jobId);

    // Trigger processing
    void this.processQueue();

    return jobId;
  }

  /**
   * Get job status and result
   */
  getStatus(jobId: string): JobResult | null {
    const job = this.jobs.get(jobId);
    if (!job) {
      return null;
    }

    const result: JobResult = {
      job_id: job.id,
      status: job.status,
      created_at: job.createdAt,
    };

    if (job.result !== undefined) {
      result.result = job.result;
    }
    if (job.error !== undefined) {
      result.error = job.error;
    }
    if (job.startedAt !== undefined) {
      result.started_at = job.startedAt;
    }
    if (job.completedAt !== undefined) {
      result.completed_at = job.completedAt;
    }

    return result;
  }

  /**
   * Cancel a job
   */
  cancel(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    if (!job) {
      return false;
    }

    if (job.status === 'queued') {
      job.status = 'cancelled';
      job.completedAt = Date.now();
      // Remove from queue
      const index = this.queue.indexOf(jobId);
      if (index > -1) {
        this.queue.splice(index, 1);
      }
      return true;
    }

    if (job.status === 'running') {
      // Mark as cancelled - actual cancellation is not possible mid-execution
      job.status = 'cancelled';
      job.completedAt = Date.now();
      return true;
    }

    return false;
  }

  /**
   * Process queued jobs
   */
  private async processQueue(): Promise<void> {
    while (this.queue.length > 0 && this.processing.size < this.maxConcurrent) {
      const jobId = this.queue.shift();
      if (!jobId) {
        break;
      }

      const job = this.jobs.get(jobId);
      if (!job || job.status === 'cancelled') {
        continue;
      }

      this.processing.add(jobId);
      void this.executeJob(jobId).finally(() => {
        this.processing.delete(jobId);
        // Check for more jobs
        if (this.queue.length > 0) {
          void this.processQueue();
        }
      });
    }
  }

  /**
   * Execute a job
   */
  private async executeJob(jobId: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) {
      return;
    }

    job.status = 'running';
    job.startedAt = Date.now();

    try {
      if (job.toolName === 'get_component_html') {
        const result = await this.executeGetComponentHTML(job.input);

        // Check if cancelled during execution (status can be changed by cancel())
        if ((job.status as JobStatus) === 'cancelled') {
          return;
        }

        job.result = result;
        job.status = 'completed';
      } else {
        throw new Error(`Unknown tool: ${job.toolName}`);
      }
    } catch (error: any) {
      // Check if cancelled during execution (status can be changed by cancel())
      if ((job.status as JobStatus) !== 'cancelled') {
        job.error = error.message || 'Unknown error';
        job.status = 'failed';
      }
    }

    job.completedAt = Date.now();
  }

  /**
   * Run get_component_html synchronously (waits for result)
   */
  async runSync(toolName: string, input: any): Promise<any> {
    if (toolName === 'get_component_html') {
      return this.executeGetComponentHTML(input);
    }
    throw new Error(`Unknown tool: ${toolName}`);
  }

  /**
   * Execute get_component_html logic
   */
  private async executeGetComponentHTML(input: any): Promise<any> {
    const client = getSharedStorybookClient();
    const timeout = input.timeout
      ? getEnvironmentTimeout(input.timeout)
      : getEnvironmentTimeout(OPERATION_TIMEOUTS.fetchComponentHTML);

    // Auto-resolve componentId if it doesn't contain variant suffix
    let storyId = input.componentId;
    if (!storyId.includes('--')) {
      const storiesIndex = await client.fetchStoriesIndex();
      const storiesData = storiesIndex.stories || storiesIndex.entries;
      const componentIdLower = storyId.toLowerCase();

      // Find first matching story (prefer --default if exists)
      let resolvedStoryId: string | null = null;
      let defaultStoryId: string | null = null;

      for (const [id, entry] of Object.entries(storiesData as Record<string, any>)) {
        // A docs page shares the component's id prefix but has nothing to
        // render into #storybook-root, and it usually sorts first.
        if (isDocsEntry(entry)) {
          continue;
        }
        const storyComponentId = id.split('--')[0] || '';
        if (storyComponentId.toLowerCase() === componentIdLower) {
          if (!resolvedStoryId) {
            resolvedStoryId = id;
          }
          if (id.endsWith('--default')) {
            defaultStoryId = id;
          }
        }
      }

      storyId = defaultStoryId || resolvedStoryId;
      if (!storyId) {
        throw new Error(`No stories found for component: ${input.componentId}`);
      }
    }

    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Operation timed out after ${timeout}ms`));
      }, timeout);
    });

    let componentHTML: ComponentHTML;
    try {
      componentHTML = (await Promise.race([
        client.fetchComponentHTML(storyId, { timeoutMs: timeout }),
        timeoutPromise,
      ])) as ComponentHTML;
    } finally {
      // Left running, this timer kept the process alive for up to a minute
      // after the client had gone.
      clearTimeout(timer);
    }

    // Filter Storybook CSS if styles requested
    const filteredStyles = input.includeStyles
      ? filterStorybookStyles(componentHTML.styles || [])
      : undefined;

    return {
      storyId: componentHTML.storyId,
      html: componentHTML.html,
      classes: componentHTML.classes,
      ...(filteredStyles && { styles: filteredStyles }),
    };
  }

  /**
   * Clean up old completed jobs (TTL: 1 hour)
   */
  private cleanup(): void {
    const ttl = 60 * 60 * 1000; // 1 hour
    const now = Date.now();

    for (const [jobId, job] of this.jobs) {
      if (
        job.completedAt &&
        (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') &&
        now - job.completedAt > ttl
      ) {
        this.jobs.delete(jobId);
      }
    }
  }

  /**
   * Start background processor
   */
  startProcessor(): void {
    if (this.processorInterval) {
      return;
    }

    // Process queue every second
    this.processorInterval = setInterval(() => {
      if (this.queue.length > 0 && this.processing.size < this.maxConcurrent) {
        void this.processQueue();
      }
    }, 1000);
    // Housekeeping must never be the reason the process is still running.
    this.processorInterval.unref();

    // Cleanup every 5 minutes
    this.cleanupInterval = setInterval(
      () => {
        this.cleanup();
      },
      5 * 60 * 1000
    );
    this.cleanupInterval.unref();
  }

  /**
   * Stop background processor
   */
  stopProcessor(): void {
    if (this.processorInterval) {
      clearInterval(this.processorInterval);
      this.processorInterval = null;
    }
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
  }

  /**
   * Get queue statistics
   */
  getStats(): { queued: number; running: number; completed: number; failed: number } {
    let queued = 0;
    let running = 0;
    let completed = 0;
    let failed = 0;

    for (const job of this.jobs.values()) {
      switch (job.status) {
        case 'queued':
          queued++;
          break;
        case 'running':
          running++;
          break;
        case 'completed':
          completed++;
          break;
        case 'failed':
        case 'cancelled':
          failed++;
          break;
      }
    }

    return { queued, running, completed, failed };
  }

  /**
   * List all jobs with optional filter
   */
  listJobs(filter: 'all' | 'active' | 'completed' = 'all'): Array<{
    job_id: string;
    status: JobStatus;
    component_id: string;
    created_at: number;
    started_at?: number;
  }> {
    const result: Array<{
      job_id: string;
      status: JobStatus;
      component_id: string;
      created_at: number;
      started_at?: number;
    }> = [];

    for (const job of this.jobs.values()) {
      // Apply filter
      if (filter === 'active' && !['queued', 'running'].includes(job.status)) {
        continue;
      }
      if (filter === 'completed' && ['queued', 'running'].includes(job.status)) {
        continue;
      }

      const item: {
        job_id: string;
        status: JobStatus;
        component_id: string;
        created_at: number;
        started_at?: number;
      } = {
        job_id: job.id,
        status: job.status,
        component_id: job.input?.componentId || 'unknown',
        created_at: job.createdAt,
      };

      if (job.startedAt !== undefined) {
        item.started_at = job.startedAt;
      }

      result.push(item);
    }

    return result;
  }
}

export const jobQueue = new JobQueue();
