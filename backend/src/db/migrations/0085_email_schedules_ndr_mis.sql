-- The email scheduler offers the NDR report and the MIS report too (same keys as the MIS Report page's report types: 'ndr', 'mis').
ALTER TABLE email_schedules DROP CONSTRAINT IF EXISTS email_schedules_report_type_check;
ALTER TABLE email_schedules ADD CONSTRAINT email_schedules_report_type_check
  CHECK (report_type IN ('pickup_pending', 'delivery', 'delivery_failed', 'ndr', 'mis'));
