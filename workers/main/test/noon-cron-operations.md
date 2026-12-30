# Noon Cron behavior

The noon Worker Cron is identified by its cron expression, not by the seconds in the provider timestamp. It requests zero-rate access until the current date's 12:20 KST. The serialized writer protects active sessions and treats an already expired opening as unchanged, without publishing an empty transition.

The handler intentionally does not check an earliest execution time or compare the event's occurrence date to the current date. If today's cron somehow arrives before noon, or an older event arrives on a later day before 12:20 KST, the current date's cutoff does not prevent an opening. The unchanged production schedule is daily at noon KST; midnight decay is a separate trigger.
