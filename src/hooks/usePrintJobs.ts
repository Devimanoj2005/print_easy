import { useState, useEffect, useCallback } from 'react';
import { getSessionId } from '@/lib/session';
import {
  clearSessionJobs,
  createLocalPrintJob,
  getJobsBySession,
} from '@/lib/printStore';
import type { PrintJob, PrintSettings } from '@/types/printJob';
import { toast } from 'sonner';

export function usePrintJobs() {
  const [jobs, setJobs] = useState<PrintJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);

  const sessionId = getSessionId();

  const fetchJobs = useCallback(async () => {
    try {
      setJobs(getJobsBySession(sessionId));
    } catch (err) {
      console.error('Error fetching jobs:', err);
      toast.error('Failed to load print jobs');
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    fetchJobs();

    // Check for expired jobs every minute
    const interval = setInterval(() => {
      setJobs(prev => prev.map(job => {
        if (job.status === 'pending' && new Date(job.expires_at) < new Date()) {
          return { ...job, status: 'expired' as const };
        }
        return job;
      }));
    }, 60000);

    return () => clearInterval(interval);
  }, [fetchJobs]);

  const createJob = async (file: File, settings: PrintSettings): Promise<PrintJob | null> => {
    setCreating(true);

    try {
      const newJob = await createLocalPrintJob(file, settings, sessionId);
      setJobs(prev => [newJob, ...prev]);
      toast.success('Print job created successfully!');
      return newJob;
    } catch (err) {
      console.error('Error creating job:', err);
      toast.error('Failed to create print job');
      return null;
    } finally {
      setCreating(false);
    }
  };

  const clearJobs = useCallback(async () => {
    try {
      await clearSessionJobs(sessionId);
      setJobs([]);
    } catch (err) {
      console.error('Error clearing jobs:', err);
      toast.error('Failed to clear history');
    }
  }, [sessionId]);

  return {
    jobs,
    loading,
    creating,
    createJob,
    refreshJobs: fetchJobs,
    clearJobs,
  };
}
