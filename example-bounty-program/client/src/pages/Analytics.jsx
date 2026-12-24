/**
 * Analytics Page
 * Displays system diagnostics including arbiter availability, bounty statistics,
 * submission metrics, and system health
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import {
  BarChart3,
  RefreshCw,
  AlertTriangle,
  Activity,
  Users,
  TrendingUp,
  Server,
  Clock,
  CheckCircle,
  XCircle,
  Hourglass,
  Coins,
  FileText,
  Zap,
  Award,
  ExternalLink,
  LayoutTemplate,
  UserCheck,
  Trophy,
  Link2
} from 'lucide-react';
import { useToast } from '../components/Toast';
import ScoreSpreadSection from '../components/ScoreSpreadSection';
import { apiService } from '../services/api';
import { config } from '../config';
import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  BarElement,
  ArcElement,
  Title,
  Tooltip,
  Legend
} from 'chart.js';
import { Bar, Doughnut } from 'react-chartjs-2';
import './Analytics.css';

// Register Chart.js components
ChartJS.register(
  CategoryScale,
  LinearScale,
  BarElement,
  ArcElement,
  Title,
  Tooltip,
  Legend
);

// Chart text/grid colours follow the theme (CSS can't reach canvas drawing).
const prefersDark = typeof window !== 'undefined'
  && typeof window.matchMedia === 'function'
  && window.matchMedia('(prefers-color-scheme: dark)').matches;
ChartJS.defaults.color = prefersDark ? '#94a3b8' : '#64748b';
ChartJS.defaults.borderColor = prefersDark ? 'rgba(148, 163, 184, 0.18)' : 'rgba(0, 0, 0, 0.1)';
ChartJS.defaults.elements.arc.borderColor = prefersDark ? '#1e293b' : '#ffffff';

// Chart color palette
const COLORS = {
  active: '#22c55e',
  new: '#8b5cf6',
  frozen: '#f59e0b',
  blocked: '#ef4444',
  inactive: '#6b7280',
  open: '#22c55e',
  expired: '#f59e0b',
  awarded: '#3b82f6',
  closed: '#6b7280',
  orphaned: '#a855f7',
  approvedPaid: '#22c55e',
  approvedUnpaid: '#86efac',
  passPending: '#4ade80',
  awaitingCreator: '#14b8a6',
  awaitingRerun: '#eab308',
  noResult: '#6b7280',
  hardFail: '#ef4444',
  evaluating: '#f59e0b',
  prepared: '#3b82f6',
  unknown: '#a855f7'
};

// Arbiter status descriptions for tooltips: the v2 keeper states, named as the server's
// arbiterStatus() names them (server/utils/verdiktaService.js): active, new, frozen, blocked, inactive.
const ARBITER_STATUS_DESCRIPTIONS = {
  Active: 'Registered and selectable: not paused, exiting, under-staked, banned, blocked or frozen',
  New: 'Selectable, with both scores still at the keeper\'s starting value (points().start)',
  Frozen: 'Not drawn until it answers: a health call went unanswered past the deadline, or its chain is re-syncing',
  Blocked: 'Banned, or locked by the keeper (the Table 2 lock after a score reached 0) until its block ends',
  Inactive: 'Paused, exiting or under-staked (or no longer registered): never drawn'
};

// Bounty status descriptions for tooltips
const BOUNTY_STATUS_DESCRIPTIONS = {
  Open: 'Bounty is active and accepting submissions',
  Expired: 'Bounty deadline has passed without being awarded',
  Awarded: 'Bounty has been awarded to a winning submission',
  Closed: 'Bounty has been closed by the creator',
  Orphaned: 'Bounty has no associated work products or submissions'
};


// Submission status descriptions for tooltips
// Outcomes follow the escrow's Q-of-N rule: a round passes when at least Q arbiter scores reach
// the threshold, soft-fails (may re-run) with R..Q-1, and hard-fails (bond forfeited) below R.
const SUBMISSION_STATUS_DESCRIPTIONS = {
  ApprovedPaid: 'Passed (at least Q arbiter scores at the threshold, or approved by the creator) and paid',
  ApprovedUnpaid: 'Passed, but another submission was paid first',
  PassPending: 'The round passed (at least Q scores at the threshold); finalize pays it',
  AwaitingCreator: 'Waiting for the bounty creator\'s approval window',
  AwaitingRerun: 'Soft fail (R to Q-1 scores at the threshold), or a round with no result: may re-run within 2 hours, keeping its place and bond',
  NoResult: 'No result: the round failed or was cancelled, a re-run was not taken in time (RERUN_EXPIRED), or half of the jury could not fetch the submitted work (WORK_UNAVAILABLE: final, the oracle prepay is kept); the bond is returned',
  HardFail: 'Hard fail: fewer than R arbiter scores at the threshold; the bond went to the creator',
  Evaluating: 'The round is running (draw, commits, reveals) and has no result yet',
  Prepared: 'Prepared on-chain but not started',
  Unknown: 'Submission has an unrecognized status'
};
// Doughnut order: [byOutcome key, label, description key]
const SUBMISSION_BUCKETS = [
  ['approvedPaid', 'Approved (Paid)', 'ApprovedPaid'],
  ['approvedUnpaid', 'Approved (Unpaid)', 'ApprovedUnpaid'],
  ['passPending', 'Passed, to finalize', 'PassPending'],
  ['awaitingCreator', 'Awaiting creator', 'AwaitingCreator'],
  ['awaitingRerun', 'Soft fail / re-run', 'AwaitingRerun'],
  ['noResult', 'No result', 'NoResult'],
  ['hardFail', 'Hard fail', 'HardFail'],
  ['evaluating', 'Evaluating', 'Evaluating'],
  ['prepared', 'Prepared', 'Prepared'],
  ['unknown', 'Unknown', 'Unknown']
];

// How the creator started the rubric (job.rubricTemplate.source). Bounties labelled after
// the fact have source 'unknown' and are left out of the "Started from" column.
const RUBRIC_SOURCE_LABELS = {
  template: 'Picked template',
  reissue: 'Re-issue',
  import: 'Imported draft',
  library: 'Saved rubric',
  scratch: 'From scratch',
  reference: 'By key (API)',
  api: 'API'
};

// A share that rounds to 0% but isn't zero reads "<1%", so a used template never shows 0%.
const percentOf = (n, total) => {
  if (!(total > 0)) return '-';
  const pct = Math.round((n / total) * 100);
  return n > 0 && pct === 0 ? '<1%' : `${pct}%`;
};

function Analytics() {
  const navigate = useNavigate();
  const toast = useToast();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(null);
  const [lastUpdated, setLastUpdated] = useState(null);
  const isMountedRef = useRef(true);

  const loadAnalytics = useCallback(async (silent = false) => {
    if (!isMountedRef.current) return;

    try {
      if (!silent) setLoading(true);
      setError(null);

      const result = await apiService.getAnalyticsOverview();

      if (isMountedRef.current) {
        if (result.success) {
          setData(result.data);
          setLastUpdated(new Date());
        } else {
          throw new Error(result.error || 'Failed to load analytics');
        }
      }
    } catch (err) {
      if (isMountedRef.current) {
        console.error('Error loading analytics:', err);
        setError(err.message || 'Failed to load analytics');
        if (!silent) toast.error('Failed to load analytics data');
      }
    } finally {
      if (isMountedRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [toast]);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await apiService.refreshAnalytics();
      await loadAnalytics(true);
      toast.success('Analytics refreshed');
    } catch (err) {
      toast.error('Failed to refresh analytics');
      setRefreshing(false);
    }
  };

  useEffect(() => {
    isMountedRef.current = true;
    loadAnalytics();

    return () => {
      isMountedRef.current = false;
    };
  }, [loadAnalytics]);

  // Format time ago
  const formatTimeAgo = (date) => {
    if (!date) return 'Never';
    const seconds = Math.floor((new Date() - date) / 1000);
    if (seconds < 60) return `${seconds}s ago`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    return `${hours}h ago`;
  };

  if (loading) {
    return (
      <div className="analytics">
        <div className="loading">
          <div className="spinner"></div>
          <p>Loading analytics...</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="analytics">
        <div className="error-container">
          <AlertTriangle size={48} />
          <h2>Failed to Load Analytics</h2>
          <p>{error}</p>
          <button onClick={() => loadAnalytics()} className="btn btn-primary">
            <RefreshCw size={16} /> Try Again
          </button>
        </div>
      </div>
    );
  }

  // Format class label: "128 (Core)" if shortName available, otherwise just "128"
  const formatClassLabel = (cls) => {
    return cls.shortName ? `${cls.classId} (${cls.shortName})` : String(cls.classId);
  };

  // Prepare chart data for arbiter availability
  const arbiterChartData = data?.arbiters?.byClass ? {
    labels: Object.values(data.arbiters.byClass).map(formatClassLabel),
    datasets: [
      {
        label: 'Active',
        data: Object.values(data.arbiters.byClass).map(c => c.active ?? 0),
        backgroundColor: COLORS.active
      },
      {
        label: 'New',
        data: Object.values(data.arbiters.byClass).map(c => c.new ?? 0),
        backgroundColor: COLORS.new
      },
      {
        label: 'Frozen',
        data: Object.values(data.arbiters.byClass).map(c => c.frozen ?? c.unresponsive ?? 0),
        backgroundColor: COLORS.frozen
      },
      {
        label: 'Blocked',
        data: Object.values(data.arbiters.byClass).map(c => c.blocked ?? 0),
        backgroundColor: COLORS.blocked
      },
      {
        label: 'Inactive',
        data: Object.values(data.arbiters.byClass).map(c => c.inactive ?? 0),
        backgroundColor: COLORS.inactive
      }
    ]
  } : null;

  // Prepare chart data for bounty status
  const bountyChartData = data?.bounties?.byStatus ? {
    labels: ['Open', 'Expired', 'Awarded', 'Closed', 'Orphaned'],
    datasets: [{
      data: [
        data.bounties.byStatus.OPEN || 0,
        data.bounties.byStatus.EXPIRED || 0,
        data.bounties.byStatus.AWARDED || 0,
        data.bounties.byStatus.CLOSED || 0,
        data.bounties.byStatus.ORPHANED || 0
      ],
      backgroundColor: [
        COLORS.open,
        COLORS.expired,
        COLORS.awarded,
        COLORS.closed,
        COLORS.orphaned
      ]
    }]
  } : null;

  // Prepare chart data for submission outcomes
  const submissionChartData = data?.submissions?.byOutcome ? {
    labels: SUBMISSION_BUCKETS.map(([, label]) => label),
    datasets: [{
      data: SUBMISSION_BUCKETS.map(([key]) => data.submissions.byOutcome[key] || 0),
      backgroundColor: SUBMISSION_BUCKETS.map(([key]) => COLORS[key])
    }]
  } : null;

  const chartOptions = {
    responsive: true,
    maintainAspectRatio: true,
    plugins: {
      legend: {
        position: 'bottom'
      }
    }
  };

  // Bounty chart uses custom legend with tooltips, so disable built-in legend
  const bountyChartOptions = {
    responsive: true,
    maintainAspectRatio: true,
    plugins: {
      legend: {
        display: false
      }
    }
  };

  // Submission chart uses custom legend with tooltips, so disable built-in legend
  const submissionChartOptions = {
    responsive: true,
    maintainAspectRatio: true,
    plugins: {
      legend: {
        display: false
      }
    }
  };

  const arbiterChartOptions = {
    responsive: true,
    maintainAspectRatio: false,
    scales: {
      x: {
        stacked: true,
        title: {
          display: true,
          text: 'Class'
        }
      },
      y: {
        stacked: true,
        beginAtZero: true,
        title: {
          display: true,
          text: 'Arbiter Count'
        }
      }
    },
    plugins: {
      legend: {
        display: false // Using custom legend for tooltip support
      },
      tooltip: {
        callbacks: {
          afterLabel: (context) => {
            const status = context.dataset.label;
            return ARBITER_STATUS_DESCRIPTIONS[status]
              ? `\n${ARBITER_STATUS_DESCRIPTIONS[status]}`
              : '';
          }
        }
      }
    }
  };

  const barChartOptions = {
    ...chartOptions,
    scales: {
      x: { stacked: true },
      y: { stacked: true, beginAtZero: true }
    }
  };

  // Rubric template usage
  const templateUsage = data?.templates || null;
  const templateRows = templateUsage?.templates || [];
  const templateTotal = (field) => templateRows.reduce((n, t) => n + (t[field] || 0), 0);
  const fundedOnChain = templateUsage?.totals?.onChain || 0;
  const formatVersions = (versions) => Object.entries(versions || {})
    .map(([version, n]) => `${version} ×${n}`).join(', ') || '-';
  const formatVia = (via) => (via ? `${via.site.onChain} / ${via.agent.onChain}` : '-');
  const rubricTemplateRows = templateRows.filter((t) => t.kind !== 'service');
  const serviceTemplateRows = templateRows.filter((t) => t.kind === 'service');
  const formatSources = (sources) => Object.entries(sources || {})
    .filter(([source]) => RUBRIC_SOURCE_LABELS[source])
    .map(([source, n]) => `${RUBRIC_SOURCE_LABELS[source]} ×${n}`).join(', ') || '-';

  // One row of the template table; "other" rows (no template, no rubric) have no match columns.
  const templateRow = (t, { other = false, title } = {}) => (
    <tr key={t.key} className={other ? 'template-row-other' : undefined} title={title}>
      <td>{other ? t.label : <strong>{t.label}</strong>}</td>
      <td>{t.onChain}</td>
      <td>{percentOf(t.onChain, fundedOnChain)}</td>
      <td>{t.awarded}</td>
      <td>{formatVia(t.via)}</td>
      <td>{t.created}</td>
      <td>{other ? '-' : t.exact}</td>
      <td>{other ? '-' : t.modified}</td>
      <td>{other ? '-' : formatVersions(t.versions)}</td>
      <td>{t.key === 'unclassified' ? '-' : formatSources(t.sources)}</td>
    </tr>
  );

  return (
    <div className="analytics">
      {/* Header */}
      <div className="page-header">
        <div className="header-content">
          <h1><BarChart3 size={28} className="inline-icon" /> Analytics</h1>
          <p>System diagnostics and performance metrics</p>
        </div>
        <div className="header-actions">
          <span className="last-updated">
            <Clock size={14} /> Updated {formatTimeAgo(lastUpdated)}
          </span>
          <button
            onClick={handleRefresh}
            className="btn btn-secondary btn-with-icon"
            disabled={refreshing}
          >
            <RefreshCw size={14} className={refreshing ? 'spinning' : ''} />
            {refreshing ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>
      </div>

      {/* Arbiter Availability Section */}
      <section className="analytics-section">
        <h2 title="A draw picks K distinct eligible arbiters from the bounty's class (selectable and priced at or below its fee ceiling); with fewer, every draw fails. The commit window closes at M+ commits (or after T+ with at least M), M are promoted, and the N-th reveal finalizes."><Users size={20} className="inline-icon" /> Arbiter Availability</h2>
        {(!data?.arbiters?.verdiktaConnected || data?.arbiters?.stale) && (
          <div className="info-banner">
            <AlertTriangle size={16} />
            <span>{data?.arbiters?.message || 'Verdikta aggregator not connected'}</span>
          </div>
        )}
        <div className="section-content">
          {arbiterChartData && Object.keys(data.arbiters.byClass).length > 0 ? (
            <>
              <div className="chart-container chart-bar">
                <Bar data={arbiterChartData} options={arbiterChartOptions} />
                <div className="custom-legend">
                  <span className="legend-item" title={ARBITER_STATUS_DESCRIPTIONS.Active}>
                    <span className="legend-color" style={{ backgroundColor: COLORS.active }}></span>
                    Active
                  </span>
                  <span className="legend-item" title={ARBITER_STATUS_DESCRIPTIONS.New}>
                    <span className="legend-color" style={{ backgroundColor: COLORS.new }}></span>
                    New
                  </span>
                  <span className="legend-item" title={ARBITER_STATUS_DESCRIPTIONS.Frozen}>
                    <span className="legend-color" style={{ backgroundColor: COLORS.frozen }}></span>
                    Frozen
                  </span>
                  <span className="legend-item" title={ARBITER_STATUS_DESCRIPTIONS.Blocked}>
                    <span className="legend-color" style={{ backgroundColor: COLORS.blocked }}></span>
                    Blocked
                  </span>
                  <span className="legend-item" title={ARBITER_STATUS_DESCRIPTIONS.Inactive}>
                    <span className="legend-color" style={{ backgroundColor: COLORS.inactive }}></span>
                    Inactive
                  </span>
                </div>
              </div>
              <div className="stats-table">
                <h3 className="table-title">Availability by Class</h3>
                <table>
                  <thead>
                    <tr>
                      <th>Class</th>
                      <th title="Total number of Chainlink operator contracts used to serve the arbiters in this class" className="tooltip-header">Operators</th>
                      <th title={ARBITER_STATUS_DESCRIPTIONS.Active} className="tooltip-header">Active</th>
                      <th title={ARBITER_STATUS_DESCRIPTIONS.New} className="tooltip-header">New</th>
                      <th title={ARBITER_STATUS_DESCRIPTIONS.Frozen} className="tooltip-header">Frozen</th>
                      <th title={ARBITER_STATUS_DESCRIPTIONS.Blocked} className="tooltip-header">Blocked</th>
                      <th title={ARBITER_STATUS_DESCRIPTIONS.Inactive} className="tooltip-header">Inactive</th>
                      <th>Total</th>
                      <th>Avg Quality</th>
                      <th>Avg Timeliness</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.values(data.arbiters.byClass).map((cls) => (
                      <tr key={cls.classId}>
                        <td>
                          <a
                            href={`/class/${cls.classId}`}
                            onClick={(e) => { e.preventDefault(); navigate(`/class/${cls.classId}`); }}
                            title={`${cls.operatorList?.length ?? 0} distinct address${(cls.operatorList?.length ?? 0) !== 1 ? 'es' : ''} — click for details`}
                            style={{ color: 'inherit', textDecoration: 'underline', cursor: 'pointer' }}
                          >
                            <strong>{formatClassLabel(cls)}</strong>
                          </a>
                        </td>
                        <td
                          title={cls.operatorList?.length > 0 ? cls.operatorList.join('\n') : 'No operators'}
                          style={{ cursor: cls.operatorList?.length > 0 ? 'help' : 'default' }}
                        >{cls.operators ?? '-'}</td>
                        <td style={{ color: COLORS.active, fontWeight: 600 }}>{cls.active ?? '-'}</td>
                        <td style={{ color: COLORS.new, fontWeight: 600 }}>{cls.new ?? '-'}</td>
                        <td style={{ color: COLORS.frozen, fontWeight: 600 }}>{cls.frozen ?? cls.unresponsive ?? '-'}</td>
                        <td style={{ color: COLORS.blocked, fontWeight: 600 }}>{cls.blocked ?? '-'}</td>
                        <td style={{ color: COLORS.inactive, fontWeight: 600 }}>{cls.inactive ?? '-'}</td>
                        <td>{cls.total ?? '-'}</td>
                        <td>{cls.avgQualityScore ?? '-'}</td>
                        <td>{cls.avgTimelinessScore ?? '-'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          ) : (
            <div className="empty-state">
              <Users size={32} />
              <p>No arbiter data available</p>
            </div>
          )}
          {data?.arbiters?.totalOracles != null && (
            <div className="stat-highlight">
              <strong>{data.arbiters.totalOracles}</strong> total registered oracles
            </div>
          )}
        </div>
      </section>

      {/* Bounty Statistics Section */}
      <section className="analytics-section">
        <h2><Coins size={20} className="inline-icon" /> Bounty Statistics</h2>
        <div className="section-content">
          <div className="stat-grid">
            <div className="stat-card" title="Total number of bounties created in the system">
              <div className="stat-icon"><FileText size={24} /></div>
              <div className="stat-value">{data?.bounties?.totalBounties ?? 0}</div>
              <div className="stat-label">Total Bounties</div>
            </div>
            <div className="stat-card" title="Total ETH value across all bounties">
              <div className="stat-icon"><Coins size={24} /></div>
              <div className="stat-value">{data?.bounties?.totalETH ?? 0} ETH</div>
              <div className="stat-label">Total Value</div>
            </div>
            <div className="stat-card" title="Average ETH value per bounty">
              <div className="stat-icon"><TrendingUp size={24} /></div>
              <div className="stat-value">{data?.bounties?.avgBountyAmount ?? 0} ETH</div>
              <div className="stat-label">Avg Bounty</div>
            </div>
            <div className="stat-card warning" title={BOUNTY_STATUS_DESCRIPTIONS.Orphaned}>
              <div className="stat-icon"><AlertTriangle size={24} /></div>
              <div className="stat-value">{data?.bounties?.orphanedCount ?? 0}</div>
              <div className="stat-label">Orphaned</div>
            </div>
          </div>
          {bountyChartData && (
            <div className="chart-container chart-doughnut">
              <Doughnut data={bountyChartData} options={bountyChartOptions} />
              <div className="custom-legend">
                {/* Only statuses present in the chart; zero-count entries just clutter the legend */}
                {[
                  ['Open', 'OPEN', COLORS.open],
                  ['Expired', 'EXPIRED', COLORS.expired],
                  ['Awarded', 'AWARDED', COLORS.awarded],
                  ['Closed', 'CLOSED', COLORS.closed],
                  ['Orphaned', 'ORPHANED', COLORS.orphaned],
                ].filter(([, key]) => (data?.bounties?.byStatus?.[key] || 0) > 0).map(([label, key, color]) => (
                  <span key={key} className="legend-item" title={BOUNTY_STATUS_DESCRIPTIONS[label]}>
                    <span className="legend-color" style={{ backgroundColor: color }}></span>
                    {label}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Rubric Template Usage Section */}
      {templateUsage && (
        <section className="analytics-section">
          <h2><LayoutTemplate size={20} className="inline-icon" /> Rubric Templates</h2>
          <div className="section-content">
            <div className="stat-grid">
              <div className="stat-card" title="Bounties funded on chain whose rubric came from a create-page template, as is or edited">
                <div className="stat-icon"><LayoutTemplate size={24} /></div>
                <div className="stat-value">{templateTotal('onChain')}</div>
                <div className="stat-label">Funded From a Template</div>
              </div>
              <div className="stat-card" title="Share of all bounties funded on chain">
                <div className="stat-icon"><TrendingUp size={24} /></div>
                <div className="stat-value">{percentOf(templateTotal('onChain'), fundedOnChain)}</div>
                <div className="stat-label">Of Funded Bounties</div>
              </div>
              <div className="stat-card success" title={`Every bounty whose rubric came from a template, funded or not: ${templateTotal('exact')} used as is, ${templateTotal('modified')} edited`}>
                <div className="stat-icon"><CheckCircle size={24} /></div>
                <div className="stat-value">{templateTotal('created')}</div>
                <div className="stat-label">Created From a Template</div>
              </div>
              <div className="stat-card warning" title="Of the bounties created from a template: the rubric has a template's criteria with different wording, weights or forbidden content, or the creator picked a template and changed its criteria">
                <div className="stat-icon"><FileText size={24} /></div>
                <div className="stat-value">{templateTotal('modified')}</div>
                <div className="stat-label">Edited Copies</div>
              </div>
            </div>
            <div className="stats-table template-table">
              <h3 className="table-title">Usage by Template</h3>
              <table>
                <thead>
                  <tr>
                    <th>Template</th>
                    <th title={templateUsage.stages?.onChain} className="tooltip-header">Funded</th>
                    <th title="Share of all bounties funded on chain" className="tooltip-header">Share</th>
                    <th title={templateUsage.stages?.awarded} className="tooltip-header">Awarded</th>
                    <th title={`Funded, by who created it: ${templateUsage.stages?.via || ''}`} className="tooltip-header">Site / Agent</th>
                    <th title={templateUsage.stages?.created} className="tooltip-header">Created</th>
                    <th title="Rubric is a template version word for word" className="tooltip-header">As Is</th>
                    <th title="Template criteria with different wording, weights or forbidden content" className="tooltip-header">Edited</th>
                    <th title="Template versions used word for word" className="tooltip-header">Versions</th>
                    <th title="How the creator started the rubric, recorded since template tracking began; earlier bounties are not counted here" className="tooltip-header">Started From</th>
                  </tr>
                </thead>
                <tbody>
                  <tr className="template-group"><td colSpan={10}>Create page templates</td></tr>
                  {rubricTemplateRows.map((t) => templateRow(t))}
                  {serviceTemplateRows.length > 0 && (
                    <tr className="template-group" title="verdikta-discover work-order templates, which agents build bounties from">
                      <td colSpan={10}>Agent work-order templates</td>
                    </tr>
                  )}
                  {serviceTemplateRows.map((t) => templateRow(t))}
                  <tr className="template-group"><td colSpan={10}>Other rubrics</td></tr>
                  {templateRow({ key: 'none', label: 'No template', ...templateUsage.none }, { other: true, title: 'Rubrics that match no template' })}
                  {templateUsage.unclassified.created > 0 && templateRow(
                    { key: 'unclassified', label: 'No rubric stored', ...templateUsage.unclassified },
                    { other: true, title: "The site has no copy of these bounties' rubrics, so they cannot be classified" }
                  )}
                </tbody>
              </table>
              <p className="section-note">
                Each bounty is matched to a template by its rubric, so bounties created by agents through the
                API and bounties from before tracking began are counted too. Who created a bounty (site or agent)
                is recorded from 20 October 2026; earlier bounties count in neither.
              </p>
            </div>
          </div>
        </section>
      )}

      {/* Recently Fulfilled Bounties Section */}
      <section className="analytics-section">
        <h2><Award size={20} className="inline-icon" /> Recently Fulfilled Bounties</h2>
        <div className="section-content">
          {data?.fulfilledBounties?.length > 0 ? (
            <div className="stats-table fulfilled-table">
              <table>
                <thead>
                  <tr>
                    <th>Bounty</th>
                    <th>Creator</th>
                    <th>Winner</th>
                    <th>Amount</th>
                    <th>Creation Tx</th>
                    <th>Award Tx</th>
                    <th>Awarded</th>
                  </tr>
                </thead>
                <tbody>
                  {data.fulfilledBounties.map((b) => {
                    const explorerUrl = config.networks[config.network]?.explorer || 'https://sepolia.basescan.org';
                    return (
                      <tr key={b.jobId}>
                        <td>
                          <a href={`/bounty/${b.jobId}`} className="bounty-link">
                            #{b.jobId} {b.title && <span className="bounty-title-text">- {b.title}</span>}
                          </a>
                        </td>
                        <td>
                          {b.creator ? (
                            <a
                              href={`${explorerUrl}/address/${b.creator}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="address-link"
                            >
                              <code className="address-truncated">{b.creator.slice(0, 6)}...{b.creator.slice(-4)}</code>
                              <ExternalLink size={12} />
                            </a>
                          ) : 'N/A'}
                        </td>
                        <td>
                          {b.winner ? (
                            <a
                              href={`${explorerUrl}/address/${b.winner}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="address-link"
                            >
                              <code className="address-truncated">{b.winner.slice(0, 6)}...{b.winner.slice(-4)}</code>
                              <ExternalLink size={12} />
                            </a>
                          ) : 'N/A'}
                        </td>
                        <td>{Number.isFinite(Number(b.bountyAmount)) ? `${b.bountyAmount} ETH` : 'N/A'}</td>
                        <td>
                          {b.txHash ? (
                            <a
                              href={`${explorerUrl}/tx/${b.txHash}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="address-link"
                            >
                              <code className="address-truncated">{b.txHash.slice(0, 6)}...{b.txHash.slice(-4)}</code>
                              <ExternalLink size={12} />
                            </a>
                          ) : <span className="text-muted">N/A</span>}
                        </td>
                        <td>
                          {b.awardTxHash ? (
                            <a
                              href={`${explorerUrl}/tx/${b.awardTxHash}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="address-link"
                            >
                              <code className="address-truncated">{b.awardTxHash.slice(0, 6)}...{b.awardTxHash.slice(-4)}</code>
                              <ExternalLink size={12} />
                            </a>
                          ) : <span className="text-muted">N/A</span>}
                        </td>
                        <td>{b.settledAt ? new Date(b.settledAt * 1000).toLocaleDateString() : 'N/A'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="empty-state">
              <Award size={32} />
              <p>No fulfilled bounties yet</p>
            </div>
          )}
        </div>
      </section>

      {/* Bounty Hunters Section: counts here, address lists on /analytics/hunters */}
      {data?.hunters && (
        <section className="analytics-section">
          <h2><UserCheck size={20} className="inline-icon" /> Bounty Hunters</h2>
          <div className="section-content">
            <div className="stat-grid">
              <Link
                to="/analytics/hunters?view=submitters"
                className="stat-card stat-card-link"
                title="Distinct wallet addresses with at least one submission on the current contract. Click to list them."
              >
                <div className="stat-icon"><Users size={24} /></div>
                <div className="stat-value">{data.hunters.totalSubmitters ?? 0}</div>
                <div className="stat-label">Submitters</div>
              </Link>
              <Link
                to="/analytics/hunters?view=winners"
                className="stat-card stat-card-link success"
                title="Distinct wallet addresses that have been paid for at least one bounty. Click to list them."
              >
                <div className="stat-icon"><Trophy size={24} /></div>
                <div className="stat-value">{data.hunters.totalWinners ?? 0}</div>
                <div className="stat-label">Winners</div>
              </Link>
              <Link
                to="/analytics/hunters?view=connections"
                className="stat-card stat-card-link warning"
                title="Hunter addresses linked on chain to another hunter: one funded the other, they share a parent account, or tokens moved between them. Evidence of a connection, not proof of common ownership. Click for the groups and the evidence."
              >
                <div className="stat-icon"><Link2 size={24} /></div>
                <div className="stat-value">{data.hunters.linkedHunters ?? '—'}</div>
                <div className="stat-label">Linked Hunters</div>
              </Link>
            </div>
          </div>
        </section>
      )}

      {/* Submission Metrics Section */}
      <section className="analytics-section">
        <h2><Activity size={20} className="inline-icon" /> Submission Metrics</h2>
        <div className="section-content">
          <div className="stat-grid">
            <div className="stat-card">
              <div className="stat-icon"><FileText size={24} /></div>
              <div className="stat-value">{data?.submissions?.total ?? 0}</div>
              <div className="stat-label">Total Submissions</div>
            </div>
            <div className="stat-card success" title={SUBMISSION_STATUS_DESCRIPTIONS.ApprovedPaid}>
              <div className="stat-icon"><CheckCircle size={24} /></div>
              <div className="stat-value">{data?.submissions?.byOutcome?.approvedPaid ?? 0}</div>
              <div className="stat-label">Approved (Paid)</div>
            </div>
            <div className="stat-card" style={{ borderColor: COLORS.approvedUnpaid }} title={SUBMISSION_STATUS_DESCRIPTIONS.ApprovedUnpaid}>
              <div className="stat-icon" style={{ color: COLORS.approvedUnpaid }}><CheckCircle size={24} /></div>
              <div className="stat-value">{data?.submissions?.byOutcome?.approvedUnpaid ?? 0}</div>
              <div className="stat-label">Approved (Unpaid)</div>
            </div>
            <div className="stat-card" style={{ borderColor: COLORS.awaitingRerun }} title={SUBMISSION_STATUS_DESCRIPTIONS.AwaitingRerun}>
              <div className="stat-icon" style={{ color: COLORS.awaitingRerun }}><RefreshCw size={24} /></div>
              <div className="stat-value">{data?.submissions?.byOutcome?.awaitingRerun ?? 0}</div>
              <div className="stat-label">Soft Fail / Re-run</div>
            </div>
            <div className="stat-card" title={SUBMISSION_STATUS_DESCRIPTIONS.NoResult}>
              <div className="stat-icon"><Clock size={24} /></div>
              <div className="stat-value">{data?.submissions?.byOutcome?.noResult ?? 0}</div>
              <div className="stat-label">No Result</div>
            </div>
            <div className="stat-card danger" title={SUBMISSION_STATUS_DESCRIPTIONS.HardFail}>
              <div className="stat-icon"><XCircle size={24} /></div>
              <div className="stat-value">{data?.submissions?.byOutcome?.hardFail ?? 0}</div>
              <div className="stat-label">Hard Fail</div>
            </div>
            <div className="stat-card warning" title={SUBMISSION_STATUS_DESCRIPTIONS.Evaluating}>
              <div className="stat-icon"><Hourglass size={24} /></div>
              <div className="stat-value">{data?.submissions?.byOutcome?.evaluating ?? 0}</div>
              <div className="stat-label">Evaluating</div>
            </div>
          </div>
          <div className="metrics-row">
            {data?.submissions?.passRate != null && (
              <div className="metric-badge success" title="Arbiter passes (at least Q scores at the threshold) out of passes plus hard fails. Soft fails, rounds with no result and creator approvals are left out.">
                <TrendingUp size={16} />
                <span>{data.submissions.passRate}% Pass Rate (Q of N)</span>
              </div>
            )}
            {data?.submissions?.avgScore != null && (
              <div className="metric-badge">
                <Zap size={16} />
                <span title="Average aggregated FUND score of the arbiters' passes">Avg Score: {data.submissions.avgScore}</span>
              </div>
            )}
            {data?.submissions?.avgPassCount != null && (
              <div className="metric-badge" title="Average number of arbiter scores at or above the threshold per judged round">
                <span>Avg scores at threshold: {data.submissions.avgPassCount}</span>
              </div>
            )}
          </div>
          {submissionChartData && (
            <div className="chart-container chart-doughnut">
              <Doughnut data={submissionChartData} options={submissionChartOptions} />
              <div className="custom-legend">
                {SUBMISSION_BUCKETS.map(([key, label, desc]) => (
                  <span key={key} className="legend-item" title={SUBMISSION_STATUS_DESCRIPTIONS[desc]}>
                    <span className="legend-color" style={{ backgroundColor: COLORS[key] }}></span>
                    {label}
                  </span>
                ))}
              </div>
            </div>
          )}
          {(data?.submissions?.v2 || data?.rounds) && (
            <div className="stats-table">
              <h3 className="table-title">Rounds and Bonds (v2)</h3>
              <table>
                <tbody>
                  {data?.submissions?.v2 && (
                    <>
                      <tr title="Submissions that ran more than one round (a soft fail or a round with no result, then rerunSubmission)">
                        <td>Re-run submissions</td>
                        <td>{data.submissions.v2.rerunSubmissions} ({data.submissions.v2.totalRounds} rounds in all)</td>
                      </tr>
                      <tr title="BondReturned: a pass, or any exit that is not a hard fail">
                        <td>Bonds returned</td>
                        <td>{data.submissions.v2.bondsReturned} · {Number(data.submissions.v2.bondReturnedEth).toFixed(4)} ETH</td>
                      </tr>
                      <tr title="BondForfeited: a hard fail; the bond went to the bounty creator">
                        <td>Bonds forfeited</td>
                        <td>{data.submissions.v2.bondsForfeited} · {Number(data.submissions.v2.bondForfeitedEth).toFixed(4)} ETH</td>
                      </tr>
                    </>
                  )}
                  {data?.rounds && (
                    <>
                      <tr title="Ended rounds read by the score collector (its look-back)">
                        <td>Ended rounds (last {data.rounds.lookbackDays} days)</td>
                        <td>{data.rounds.rounds}: {data.rounds.finalized} finalized · {data.rounds.failed} failed · {data.rounds.cancelled} cancelled</td>
                      </tr>
                      <tr title="Unspent prepay sent to the arbiter pool, not refunded: a missed beacon quorum, a failed draw after beacons on a class larger than one selection walk, a round never drawn (cancelled), or the indivisible rest of a never-promoted round. Each draw pays an eighth of the pool to a random registered arbiter">
                        <td>Prepay to the arbiter pool</td>
                        <td>{data.rounds.poolRounds ?? 0} rounds · {Number(data.rounds.toPoolEth ?? 0).toFixed(6)} ETH</td>
                      </tr>
                      <tr title="A round with M commits that was never closed or promoted: its unspent prepay is shared equally by the slots that committed (CommitPayment)">
                        <td>Prepay shared by committers</td>
                        <td>{data.rounds.committerRounds ?? 0} rounds · {Number(data.rounds.toCommittersEth ?? 0).toFixed(6)} ETH</td>
                      </tr>
                      <tr title="The arbiter pool's payouts: an eighth of the pool at a draw, to one random registered arbiter (PoolPayment)">
                        <td>Arbiter pool payouts</td>
                        <td>{data.rounds.poolPayouts ?? 0} draws · {Number(data.rounds.poolPaidEth ?? 0).toFixed(6)} ETH</td>
                      </tr>
                      <tr title="Rounds that ran a beacon stage (BeaconStageStarted)">
                        <td>Beacon rounds</td>
                        <td>{data.rounds.beaconRounds}</td>
                      </tr>
                      <tr title="Reveals after the N-th finalized the round: scored by quality, not counted">
                        <td>Late reveals</td>
                        <td>{data.rounds.lateReveals} in {data.rounds.roundsWithLate} rounds</td>
                      </tr>
                    </>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      {/* Arbiter Score Spread: per-round sd of the N counted reveals, 14-day trend, worst-case drill-down */}
      <ScoreSpreadSection refreshKey={lastUpdated?.getTime()} />

      {/* System Health Section */}
      <section className="analytics-section">
        <h2><Server size={20} className="inline-icon" /> System Health</h2>
        <div className="section-content">
          <div className="health-grid">
            {/* Contract Addresses */}
            <div className="health-card wide">
              <div className="health-header">
                <span className={`health-status ${data?.system?.verdikta?.healthy ? 'healthy' : 'unhealthy'}`}>
                  {data?.system?.verdikta?.healthy ? <CheckCircle size={16} /> : <XCircle size={16} />}
                </span>
                <span className="health-title">Contract Addresses</span>
              </div>
              <div className="health-details">
                {data?.system?.verdikta?.configured ? (
                  <div className="contract-addresses">
                    {data.system.verdikta.aggregatorAddress && (
                      <div className="contract-row">
                        <span className="contract-label" title="One aggregator serves every jury size: each bounty carries its own jury">Verdikta Aggregator:</span>
                        <code className="address">{data.system.verdikta.aggregatorAddress}</code>
                      </div>
                    )}
                    {data.system.verdikta.keeperAddress && (
                      <div className="contract-row">
                        <span className="contract-label">Reputation Keeper:</span>
                        <code className="address">{data.system.verdikta.keeperAddress}</code>
                      </div>
                    )}
                    {data.system.bountyContract && (
                      <div className="contract-row">
                        <span className="contract-label">Bounty Escrow:</span>
                        <code className="address">{data.system.bountyContract}</code>
                      </div>
                    )}
                    {data.system.verdikta.wvdkaAddress && (
                      <div className="contract-row">
                        <span className="contract-label">wVDKA Token:</span>
                        <code className="address">{data.system.verdikta.wvdkaAddress}</code>
                      </div>
                    )}
                    {/* L1 token behind wVDKA via the OP standard bridge; only exists for the Base mainnet deployment */}
                    {config.network === 'base' && (
                      <div className="contract-row">
                        <span className="contract-label">VDKA Token (Ethereum Mainnet / L1):</span>
                        <code className="address">0x426a1A25166de6C58Be51DBa370F9B1f9acA9051</code>
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="text-muted">Not configured</p>
                )}
              </div>
            </div>

            {/* Sync Status */}
            <div className="health-card">
              <div className="health-header">
                <span className={`health-status ${data?.system?.sync?.enabled ? 'healthy' : 'neutral'}`}>
                  {data?.system?.sync?.enabled ? <CheckCircle size={16} /> : <Clock size={16} />}
                </span>
                <span className="health-title">Blockchain Sync</span>
              </div>
              <div className="health-details">
                {data?.system?.sync ? (
                  <>
                    <p>Status: {data.system.sync.isSyncing ? 'Syncing...' : 'Idle'}</p>
                    <p>Interval: {data.system.sync.intervalMinutes.toFixed(2)}m</p>
                    {data.system.sync.lastSync && (
                      <p>Last: {new Date(data.system.sync.lastSync).toLocaleTimeString()}</p>
                    )}
                  </>
                ) : (
                  <p className="text-muted">Sync not enabled</p>
                )}
              </div>
            </div>

            {/* Aggregator Config: the one aggregator; the jury (K/M/N/P, timeout) is each bounty's */}
            {[data?.system?.aggregatorConfig].filter(Boolean).map((c) => (
              <div className="health-card wide" key={c.aggregator || 'aggregator'}>
                <div className="health-header">
                  <span className="health-status healthy"><Zap size={16} /></span>
                  <span className="health-title">Aggregator Configuration</span>
                </div>
                <p className="config-note">
                  Each bounty sets its own jury: how many arbiters are drawn (K), promoted to reveal (M),
                  counted (N) and clustered for the bonus (P), and the round timeout. The values below are
                  the aggregator's limits and settings that apply to every bounty.
                </p>
                <div className="health-details config-grid">
                  {c.maxJury != null && (
                    <div className="config-item" title="The largest K a request may ask for (each request also checks the keeper's shortlist)">
                      <span className="config-label">Max Jury (K)</span>
                      <span className="config-value">{c.maxJury}</span>
                    </div>
                  )}
                  {c.maxTimeout != null && (
                    <div className="config-item" title="The longest round timeout a request may ask for; every timeout must exceed T+ and be at least 900 s. The timeout runs from the draw. A late close and promotion extend a round by up to 150 s (30 s to promote, the reveal window to reveal), so a result can come up to timeout + 150 s after the draw.">
                      <span className="config-label">Max Round Timeout</span>
                      <span className="config-value">{c.maxTimeout}s</span>
                    </div>
                  )}
                  {c.bonusFactor != null ? (
                    <div className="config-item" title="A clustered reveal's bonus is its fee x the bonus factor x K / P: a round's P bonuses total the factor x its K base fees">
                      <span className="config-label">Bonus Factor</span>
                      <span className="config-value">{c.bonusFactor / 10}x</span>
                    </div>
                  ) : c.bonusMultiplier != null && (
                    <div className="config-item" title="A clustered reveal's bonus is its fee x the multiplier">
                      <span className="config-label">Bonus Multiplier</span>
                      <span className="config-value">{c.bonusMultiplier}x</span>
                    </div>
                  )}
                  {c.tPlus != null && (
                    <div className="config-item" title={c.tPlusDivisor
                      ? `After T+ from the draw the window closes once M commits are in. A round's own T+ is this or its timeout / ${c.tPlusDivisor}, whichever is longer`
                      : 'After T+ from the draw the window closes once M commits are in'}>
                      <span className="config-label">Commit Window (T+)</span>
                      <span className="config-value">{c.tPlus}s</span>
                    </div>
                  )}
                  {c.revealWindow != null && (
                    <div className="config-item" title="Reveal time guaranteed after promotion">
                      <span className="config-label">Reveal Window</span>
                      <span className="config-value">{c.revealWindow}s</span>
                    </div>
                  )}
                  {c.drawRewardFees != null && (
                    <div className="config-item" title="Rewards in per-arbiter fees (the bounty's effective fee ceiling): for the draw (to the requester, here the submission's wallet, if it draws within 30 s; after that to whoever draws), and to whoever promotes">
                      <span className="config-label">Draw · Promote Reward</span>
                      <span className="config-value">{c.drawRewardFees} · {c.promoteRewardFees ?? '-'} fees</span>
                    </div>
                  )}
                  <div className="config-item" title="Beacon contract (JuryBeacons) and the values a beacon stage needs">
                    <span className="config-label">Beacons</span>
                    <span className="config-value">{c.beacons ? `quorum ${c.beaconQuorum ?? '?'} of ${Math.max(c.beaconPolled ?? 0, c.beaconQuorum ?? 0) || '?'}` : 'none'}</span>
                  </div>
                  {c.spreadFloor != null && (
                    <div className="config-item" title="Minimum quality spread used to classify reveals close / off / far, on the 0..1,000,000 scale">
                      <span className="config-label">Spread Floor</span>
                      <span className="config-value">{c.spreadFloor} ({c.spreadFloor / 10000} pts)</span>
                    </div>
                  )}
                  <div className="config-item">
                    <span className="config-label">Max Oracle Fee</span>
                    <span className="config-value">{c.maxOracleFee} ETH</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}

export default Analytics;
