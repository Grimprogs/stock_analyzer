import { NextResponse } from 'next/server';
import { resolveTickerOrCompanyName, clearResolutionCache, getCacheStats } from '../../../lib/tickerResolution.js';
import { enhanceQueryWithTicker, generateValuationAnalysis, isOpenAIConfigured } from '../../../lib/openaiService.js';
import { getDemoData, hasDemoData } from '../../../lib/demoData.js';

// Prefer providers in order: FinancialModelingPrep (FMP) -> Finnhub -> Alpha Vantage
const FMP_API_KEY = process.env.FMP_API_KEY || process.env.NEXT_PUBLIC_FMP_API_KEY;
const FINNHUB_API_KEY = process.env.FINNHUB_API_KEY;
const ALPHA_VANTAGE_API_KEY = process.env.NEXT_PUBLIC_ALPHA_VANTAGE_API_KEY || process.env.ALPHA_VANTAGE_API_KEY;
const ALPHA_VANTAGE_BASE = 'https://www.alphavantage.co/query';

// Function to fetch real-time price and 7-day history
async function fetchPriceHistory(ticker) {
  try {
    // Try FinancialModelingPrep first
    if (FMP_API_KEY) {
      try {
        const fmpResp = await fetch(
          `https://financialmodelingprep.com/api/v3/historical-price-full/${encodeURIComponent(ticker)}?timeseries=30&apikey=${FMP_API_KEY}`
        );
        const fmpJson = await fmpResp.json();
        const historical = fmpJson.historical || [];

        if (Array.isArray(historical) && historical.length > 0) {
          const slice = historical.slice(0, 7).reverse();
          const priceHistory = slice.map((item) => {
            const dateObj = new Date(item.date);
            const displayDate = dateObj.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
            return { date: item.date, displayDate, price: Number(item.close), dayOfWeek: dateObj.getDay() };
          });
          return priceHistory.length > 0 ? priceHistory : null;
        } else {
          console.warn(`FMP price history not available for ${ticker}`, fmpJson);
        }
      } catch (fmpErr) {
        console.warn('FMP price history request failed:', fmpErr.message || fmpErr);
      }
    }

    // Try Finnhub next
    if (FINNHUB_API_KEY) {
      const to = Math.floor(Date.now() / 1000);
      const from = to - 14 * 24 * 60 * 60; // last ~14 days to ensure 7 trading days

      const resp = await fetch(
        `https://finnhub.io/api/v1/stock/candle?symbol=${encodeURIComponent(ticker)}&resolution=D&from=${from}&to=${to}&token=${FINNHUB_API_KEY}`
      );
      const json = await resp.json();

      if (json && json.s === 'ok' && Array.isArray(json.c) && json.c.length > 0) {
        const prices = json.c;
        const times = json.t;
        const start = Math.max(0, prices.length - 7);
        const priceHistory = [];

        for (let i = start; i < prices.length; i++) {
          const tsMs = times[i] * 1000;
          const dateObj = new Date(tsMs);
          const displayDate = dateObj.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
          priceHistory.push({ date: dateObj.toISOString().split('T')[0], displayDate, price: Number(prices[i]), dayOfWeek: dateObj.getDay() });
        }

        return priceHistory.length > 0 ? priceHistory : null;
      } else {
        console.warn(`Finnhub price history not available for ${ticker}`, json);
      }
    }

    // Fallback to Alpha Vantage if configured
    if (ALPHA_VANTAGE_API_KEY) {
      const response = await fetch(
        `${ALPHA_VANTAGE_BASE}?function=TIME_SERIES_DAILY&symbol=${encodeURIComponent(ticker)}&apikey=${ALPHA_VANTAGE_API_KEY}&outputsize=compact`
      );
      const data = await response.json();

      if (data.Note || data.Error) {
        console.warn(`Price history API error: ${data.Note || data.Error}`);
        return null;
      }

      if (!data['Time Series (Daily)']) {
        console.warn(`No time series data for ${ticker}`);
        return null;
      }

      const timeSeries = data['Time Series (Daily)'];
      const dates = Object.keys(timeSeries).slice(0, 7);

      const priceHistory = dates.map((date) => {
        const dayData = timeSeries[date];
        const price = parseFloat(dayData['4. close']);
        const dateObj = new Date(date);
        const displayDate = dateObj.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        const dayOfWeek = dateObj.getDay();
        return { date, displayDate, price, dayOfWeek };
      }).reverse();

      return priceHistory.length > 0 ? priceHistory : null;
    }

    // If we reached here and demo data exists, return demo price history
    if (hasDemoData(ticker)) {
      const demo = getDemoData(ticker);
      if (demo && demo.priceHistory) return demo.priceHistory;
    }

    console.warn('No price history provider configured');
    return null;
  } catch (error) {
    console.error('Error fetching price history:', error);
    return null;
  }
}

// Function to fetch financial data
async function fetchFinancialData(ticker) {
  try {
    console.log(`Fetching financial data for ticker: ${ticker}`);

    // Try FinancialModelingPrep (FMP) first
    if (FMP_API_KEY) {
      try {
        const profileResp = await fetch(`https://financialmodelingprep.com/api/v3/profile/${encodeURIComponent(ticker)}?apikey=${FMP_API_KEY}`);
        const profileJson = await profileResp.json();
        const profile = Array.isArray(profileJson) && profileJson.length > 0 ? profileJson[0] : profileJson || {};

        const incomeResp = await fetch(`https://financialmodelingprep.com/api/v3/income-statement/${encodeURIComponent(ticker)}?limit=1&apikey=${FMP_API_KEY}`);
        const incomeJson = await incomeResp.json();
        const latestIncome = Array.isArray(incomeJson) && incomeJson.length > 0 ? incomeJson[0] : null;

        const balanceResp = await fetch(`https://financialmodelingprep.com/api/v3/balance-sheet-statement/${encodeURIComponent(ticker)}?limit=1&apikey=${FMP_API_KEY}`);
        const balanceJson = await balanceResp.json();
        const latestBalance = Array.isArray(balanceJson) && balanceJson.length > 0 ? balanceJson[0] : null;

        const cashResp = await fetch(`https://financialmodelingprep.com/api/v3/cash-flow-statement/${encodeURIComponent(ticker)}?limit=1&apikey=${FMP_API_KEY}`);
        const cashJson = await cashResp.json();
        const latestCash = Array.isArray(cashJson) && cashJson.length > 0 ? cashJson[0] : null;

        const pickNum = (obj, keys) => {
          if (!obj) return 0;
          for (const k of keys) {
            if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return Number(obj[k]);
          }
          return 0;
        };

        const companyName = profile.companyName || profile.name || profile.companyNameLong || null;
        const sector = profile.sector || profile.industry || null;
        const marketCap = pickNum(profile, ['mktCap', 'marketCap', 'market_cap', 'marketCapitalization']);

        const ebitda = pickNum(latestIncome, ['ebitda', 'EBITDA', 'ebit']);
        const netIncome = pickNum(latestIncome, ['netIncome', 'netProfit', 'netIncomeBeforeExtraordinaryItems']);
        const totalRevenue = pickNum(latestIncome, ['revenue', 'totalRevenue', 'total_revenue']);
        const operatingCashFlow = pickNum(latestCash, ['operatingCashFlow', 'operatingCashflow', 'netCashProvidedByOperatingActivities', 'netCashFromOperatingActivities']);
        const totalAssets = pickNum(latestBalance, ['totalAssets', 'total_assets']);
        const totalLiabilities = pickNum(latestBalance, ['totalLiabilities', 'total_liabilities']);
        const longTermDebt = pickNum(latestBalance, ['longTermDebt', 'long_term_debt']);
        const cashAndEquivalents = pickNum(latestBalance, ['cashAndEquivalents', 'cashAndCashEquivalents', 'cashAndShortTermInvestments', 'cash']);

        const totalDebt = longTermDebt || pickNum(latestBalance, ['totalDebt', 'total_debt']);
        const ev = (marketCap || 0) + (totalDebt || 0) - (cashAndEquivalents || 0);

        // If FMP returned something useful, return it
        if (marketCap || ebitda || operatingCashFlow || netIncome) {
          return {
            ev,
            ebitda,
            netIncome,
            totalRevenue,
            operatingCashFlow,
            marketCap,
            totalAssets,
            totalLiabilities,
            companyName,
            sector
          };
        } else {
          console.log(`FMP returned no usable metrics for ${ticker}`, { profile, latestIncome, latestBalance, latestCash });
        }
      } catch (fmpErr) {
        console.warn('FMP financial data fetch failed for', ticker, fmpErr.message || fmpErr);
      }
    }

    // Fallback to Finnhub metrics
    if (FINNHUB_API_KEY) {
      try {
        const metricResp = await fetch(`https://finnhub.io/api/v1/stock/metric?symbol=${encodeURIComponent(ticker)}&metric=all&token=${FINNHUB_API_KEY}`);
        const metricData = await metricResp.json();
        const metric = metricData.metric || {};

        const pick = (obj, keys) => {
          for (const k of keys) {
            if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return Number(obj[k]);
          }
          return 0;
        };

        const ebitda = pick(metric, ['ebitda', 'EBITDA', 'ebitdaTTM']);
        const netIncome = pick(metric, ['netIncome', 'netIncomeTTM', 'netProfit', 'netProfitTTM']);
        const totalRevenue = pick(metric, ['totalRevenue', 'revenue', 'totalRevenueTTM', 'revenueTTM']);
        const operatingCashFlow = pick(metric, ['operatingCashflow', 'operatingCashFlow', 'operatingCashFlowTTM', 'operatingCashflowTTM']);
        const totalAssets = pick(metric, ['totalAssets', 'totalAssetsTTM']);
        const totalLiabilities = pick(metric, ['totalLiabilities', 'totalLiabilitiesTTM']);
        const longTermDebt = pick(metric, ['longTermDebt', 'longTermDebtTTM']);
        const cashAndEquivalents = pick(metric, ['cashAndEquivalents', 'cashAndEquivalentsTTM', 'cashAndShortTermInvestments']);

        // Get company profile for market cap and name
        const profileResp = await fetch(`https://finnhub.io/api/v1/stock/profile2?symbol=${encodeURIComponent(ticker)}&token=${FINNHUB_API_KEY}`);
        const profile = await profileResp.json();
        const companyName = profile.name || null;
        const sector = profile.finnhubIndustry || profile.industry || null;

        // Finnhub profile.marketCapitalization is often provided in millions
        let marketCap = 0;
        if (profile && profile.marketCapitalization) {
          marketCap = Number(profile.marketCapitalization) * 1000000;
        } else if (metric.marketCapitalization) {
          marketCap = Number(metric.marketCapitalization);
        }

        const totalDebt = longTermDebt || pick(metric, ['totalDebt', 'totalDebtTTM']) || 0;
        const ev = marketCap + totalDebt - (cashAndEquivalents || 0);

        // Only return Finnhub result if it contains meaningful metrics; otherwise continue to next provider
        if (marketCap || ebitda || operatingCashFlow || netIncome) {
          return {
            ev,
            ebitda,
            netIncome,
            totalRevenue,
            operatingCashFlow,
            marketCap,
            totalAssets,
            totalLiabilities,
            companyName,
            sector
          };
        } else {
          console.log(`Finnhub returned no usable metrics for ${ticker}`, { metricData, profile });
        }
      } catch (fbErr) {
        console.warn('Finnhub fetch failed for', ticker, fbErr.message || fbErr);
      }
    }

    // Fallback to Alpha Vantage if configured (original behavior)
    if (ALPHA_VANTAGE_API_KEY) {
      try {
        // Fetch income statement
        const incomeResponse = await fetch(`${ALPHA_VANTAGE_BASE}?function=INCOME_STATEMENT&symbol=${encodeURIComponent(ticker)}&apikey=${ALPHA_VANTAGE_API_KEY}`);
        const incomeData = await incomeResponse.json();

        // Fetch balance sheet
        const balanceResponse = await fetch(`${ALPHA_VANTAGE_BASE}?function=BALANCE_SHEET&symbol=${encodeURIComponent(ticker)}&apikey=${ALPHA_VANTAGE_API_KEY}`);
        const balanceData = await balanceResponse.json();

        // Fetch cash flow
        const cashFlowResponse = await fetch(`${ALPHA_VANTAGE_BASE}?function=CASH_FLOW&symbol=${encodeURIComponent(ticker)}&apikey=${ALPHA_VANTAGE_API_KEY}`);
        const cashFlowData = await cashFlowResponse.json();

        // Fetch quote for market cap (if available)
        const quoteResponse = await fetch(`${ALPHA_VANTAGE_BASE}?function=GLOBAL_QUOTE&symbol=${encodeURIComponent(ticker)}&apikey=${ALPHA_VANTAGE_API_KEY}`);
        const quoteData = await quoteResponse.json();

        // Check for API rate limit or informational messages
        if (incomeData.Note || balanceData.Note || cashFlowData.Note || quoteData.Note) {
          const message = incomeData.Note || balanceData.Note || cashFlowData.Note || quoteData.Note;
          console.error(`Alpha Vantage API message: ${message}`);
          // Return an empty financials object so the caller can decide fallback (e.g., demo data)
          return {
            ev: 0,
            ebitda: 0,
            netIncome: 0,
            totalRevenue: 0,
            operatingCashFlow: 0,
            marketCap: 0,
            totalAssets: 0,
            totalLiabilities: 0,
            companyName: null,
            sector: null
          };
        }

        if (incomeData.Information || balanceData.Information || cashFlowData.Information || quoteData.Information) {
          const message = incomeData.Information || balanceData.Information || cashFlowData.Information || quoteData.Information;
          console.error(`Alpha Vantage information message: ${message}`);
          return {
            ev: 0,
            ebitda: 0,
            netIncome: 0,
            totalRevenue: 0,
            operatingCashFlow: 0,
            marketCap: 0,
            totalAssets: 0,
            totalLiabilities: 0,
            companyName: null,
            sector: null
          };
        }

        // If the annual reports are missing (rate limits), try the OVERVIEW endpoint as a best-effort fallback
        if (!incomeData.annualReports || !balanceData.annualReports || !cashFlowData.annualReports || !quoteData['Global Quote']) {
          try {
            const overviewResp = await fetch(`${ALPHA_VANTAGE_BASE}?function=OVERVIEW&symbol=${encodeURIComponent(ticker)}&apikey=${ALPHA_VANTAGE_API_KEY}`);
            const overview = await overviewResp.json();

            const pickOverviewNum = (obj, keys) => {
              if (!obj) return 0;
              for (const k of keys) {
                if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return Number(obj[k]);
              }
              return 0;
            };

            const marketCapOverview = pickOverviewNum(overview, ['MarketCapitalization', 'MarketCap', 'mktCap']);
            const ebitdaOverview = pickOverviewNum(overview, ['EBITDA', 'Ebitda', 'ebitda']);
            const revenueOverview = pickOverviewNum(overview, ['RevenueTTM', 'Revenue', 'totalRevenue']);
            const netIncomeOverview = pickOverviewNum(overview, ['NetIncomeTTM', 'NetIncome', 'netIncome']);

            if (marketCapOverview || ebitdaOverview || revenueOverview || netIncomeOverview) {
              const marketCap = marketCapOverview || 0;
              const totalDebt = 0;
              const cashAndEquivalents = 0;
              const ev = marketCap + totalDebt - cashAndEquivalents;
              return {
                ev,
                ebitda: ebitdaOverview,
                netIncome: netIncomeOverview,
                totalRevenue: revenueOverview,
                operatingCashFlow: 0,
                marketCap,
                totalAssets: 0,
                totalLiabilities: 0,
                companyName: overview.Name || overview.Symbol || null,
                sector: overview.Sector || null
              };
            }
          } catch (ovErr) {
            console.warn('Alpha Vantage OVERVIEW fallback failed for', ticker, ovErr.message || ovErr);
          }

          // If overview didn't help, return empty financials so upstream can decide fallback
          return {
            ev: 0,
            ebitda: 0,
            netIncome: 0,
            totalRevenue: 0,
            operatingCashFlow: 0,
            marketCap: 0,
            totalAssets: 0,
            totalLiabilities: 0,
            companyName: null,
            sector: null
          };
        }

        // Parse latest annual reports
        const latestIncome = incomeData.annualReports[0];
        const latestBalance = balanceData.annualReports[0];
        const latestCashFlow = cashFlowData.annualReports[0];

        const ebitda = parseFloat(latestIncome.ebitda) || 0;
        const netIncome = parseFloat(latestIncome.netIncome) || 0;
        const totalRevenue = parseFloat(latestIncome.totalRevenue) || 0;
        const operatingCashFlow = parseFloat(latestCashFlow.operatingCashFlow) || 0;
        const totalDebt = (parseFloat(latestBalance.totalLiabilities) || 0) - (parseFloat(latestBalance.totalCurrentLiabilities) || 0) + (parseFloat(latestBalance.longTermDebt) || 0);
        const cashAndEquivalents = parseFloat(latestBalance.cashAndCashEquivalentsAtCarryingValue) || 0;
        const totalAssets = parseFloat(latestBalance.totalAssets) || 0;
        const totalLiabilities = parseFloat(latestBalance.totalLiabilities) || 0;

        // Use Finnhub for market cap if available; otherwise try to extract from quote or overview
        let marketCap = 0;
        if (FINNHUB_API_KEY) {
          const finnhubResponse = await fetch(`https://finnhub.io/api/v1/stock/profile2?symbol=${encodeURIComponent(ticker)}&token=${FINNHUB_API_KEY}`);
          const finnhubData = await finnhubResponse.json();
          marketCap = finnhubData.marketCapitalization ? Number(finnhubData.marketCapitalization) * 1000000 : 0;
        }

        // If still zero, try to parse from quoteData or overview
        if (!marketCap) {
          if (quoteData && quoteData['Global Quote'] && quoteData['Global Quote']['05. price']) {
            // Market cap not available from quote; leave as 0
            marketCap = 0;
          }
        }

        const ev = marketCap + totalDebt - cashAndEquivalents;

        return {
          ev,
          ebitda,
          netIncome,
          totalRevenue,
          operatingCashFlow,
          marketCap,
          totalAssets,
          totalLiabilities,
          companyName: (await (async () => {
            try {
              if (FINNHUB_API_KEY) {
                const finnhubResponse = await fetch(`https://finnhub.io/api/v1/stock/profile2?symbol=${encodeURIComponent(ticker)}&token=${FINNHUB_API_KEY}`);
                const finnhubData = await finnhubResponse.json();
                return finnhubData.name || finnhubData.ticker || null;
              }
            } catch (e) {
              return null;
            }
            return null;
          })()),
          sector: null
        };
      } catch (alphaErr) {
        console.warn('Alpha Vantage fetch failed for', ticker, alphaErr.message || alphaErr);
        return {
          ev: 0,
          ebitda: 0,
          netIncome: 0,
          totalRevenue: 0,
          operatingCashFlow: 0,
          marketCap: 0,
          totalAssets: 0,
          totalLiabilities: 0,
          companyName: null,
          sector: null
        };
      }
    }

    // No configured provider returned usable data
    return {
      ev: 0,
      ebitda: 0,
      netIncome: 0,
      totalRevenue: 0,
      operatingCashFlow: 0,
      marketCap: 0,
      totalAssets: 0,
      totalLiabilities: 0,
      companyName: null,
      sector: null
    };
  } catch (error) {
    console.error('Failed to fetch financial data:', error.message || error);
    // Return empty financials so caller can fallback to demo or handle gracefully
    return {
      ev: 0,
      ebitda: 0,
      netIncome: 0,
      totalRevenue: 0,
      operatingCashFlow: 0,
      marketCap: 0,
      totalAssets: 0,
      totalLiabilities: 0,
      companyName: null,
      sector: null
    };
  }
}

// Comprehensive Valuation Calculation Functions
function calculateValuationMetrics(data) {
  const { ev, ebitda, operatingCashFlow, netIncome, marketCap, totalAssets, totalLiabilities } = data;
  
  const metrics = {};
  let verdictScores = [];

  // 1. EV/EBITDA Analysis (user-specified rule: threshold 20)
  if (ebitda && ebitda > 0) {
    metrics.evEbitda = ev / ebitda;
    let evEbitdaVerdict = 'fairly valued';
    if (metrics.evEbitda < 20) evEbitdaVerdict = 'undervalued';
    else if (metrics.evEbitda > 20) evEbitdaVerdict = 'overvalued';
    verdictScores.push({ metric: 'EV/EBITDA', value: metrics.evEbitda.toFixed(2), verdict: evEbitdaVerdict, weight: 1 });
    metrics.evEbitdaExplanation = 'EV/EBITDA is a popular valuation multiple used to compare a company’s value to its operational profitability, independent of capital structure and non-cash expenses.';
  }

  // 2. Price to Earnings (P/E) Analysis via Market Cap to Net Income
  if (netIncome && netIncome > 0) {
    metrics.pe = marketCap / netIncome;
    const peVerdict = metrics.pe < 15 ? 'undervalued' : metrics.pe > 25 ? 'overvalued' : 'fairly valued';
    verdictScores.push({ metric: 'P/E Ratio', value: metrics.pe.toFixed(2), verdict: peVerdict, weight: 1 });
  }

  // 3. Price to Book (P/B) Analysis
  if (totalAssets && totalLiabilities) {
    const bookValue = totalAssets - totalLiabilities;
    if (bookValue > 0) {
      metrics.pb = marketCap / bookValue;
      const pbVerdict = metrics.pb < 1.5 ? 'undervalued' : metrics.pb > 3 ? 'overvalued' : 'fairly valued';
      verdictScores.push({ metric: 'P/B Ratio', value: metrics.pb.toFixed(2), verdict: pbVerdict, weight: 0.8 });
    }
  }

  // 4. EV/Revenue Analysis
  if (data.totalRevenue && data.totalRevenue > 0) {
    metrics.evRevenue = ev / data.totalRevenue;
    const evRevenueVerdict = metrics.evRevenue < 2 ? 'undervalued' : metrics.evRevenue > 5 ? 'overvalued' : 'fairly valued';
    verdictScores.push({ metric: 'EV/Revenue', value: metrics.evRevenue.toFixed(2), verdict: evRevenueVerdict, weight: 0.8 });
  }

  // 5. Dividend Yield / Free Cash Flow Yield
  if (operatingCashFlow && operatingCashFlow > 0) {
    metrics.fcfYield = (operatingCashFlow / marketCap) * 100;
    const fcfYieldVerdict = metrics.fcfYield > 5 ? 'undervalued' : metrics.fcfYield < 2 ? 'overvalued' : 'fairly valued';
    verdictScores.push({ metric: 'FCF Yield', value: metrics.fcfYield.toFixed(2) + '%', verdict: fcfYieldVerdict, weight: 1 });
  }

  // 7. Cash Flow Based Valuation Range (OCF * 30 to 35)
  if (operatingCashFlow && operatingCashFlow > 0) {
    metrics.cashFlowLower = operatingCashFlow * 30;
    metrics.cashFlowUpper = operatingCashFlow * 35;
    let cfVerdict = 'fairly valued';
    if (marketCap >= metrics.cashFlowLower && marketCap <= metrics.cashFlowUpper) cfVerdict = 'fairly valued';
    else if (marketCap < metrics.cashFlowLower) cfVerdict = 'undervalued';
    else if (marketCap > metrics.cashFlowUpper) cfVerdict = 'overvalued';
    verdictScores.push({ metric: 'CashFlowMultiple', value: `${metrics.cashFlowLower.toFixed(0)} - ${metrics.cashFlowUpper.toFixed(0)}`, verdict: cfVerdict, weight: 1 });
    metrics.cashFlowExplanation = 'This is a simplified cash flow multiple valuation. High-quality companies often trade at 30–35× operating cash flow.';
  }

  // 6. Debt to Equity Ratio
  if (totalAssets && totalLiabilities) {
    const bookValue = totalAssets - totalLiabilities;
    if (bookValue > 0) {
      metrics.debtToEquity = totalLiabilities / bookValue;
      const debtVerdict = metrics.debtToEquity < 1 ? 'undervalued' : metrics.debtToEquity > 2 ? 'overvalued' : 'fairly valued';
      verdictScores.push({ metric: 'Debt/Equity', value: metrics.debtToEquity.toFixed(2), verdict: debtVerdict, weight: 0.6 });
    }
  }

  return { metrics, verdictScores };
}

function calculateOverallValuation(verdictScores) {
  if (verdictScores.length === 0) {
    return { verdict: 'insufficient data', confidence: 0, reasoning: 'Not enough data to determine valuation' };
  }

  // Weight each verdict
  let undervaluedScore = 0;
  let overvaluedScore = 0;
  let fairlyValuedScore = 0;
  let totalWeight = 0;

  verdictScores.forEach(score => {
    const weight = score.weight || 1;
    totalWeight += weight;
    
    if (score.verdict === 'undervalued') {
      undervaluedScore += weight;
    } else if (score.verdict === 'overvalued') {
      overvaluedScore += weight;
    } else {
      fairlyValuedScore += weight;
    }
  });

  // Normalize scores
  undervaluedScore /= totalWeight;
  overvaluedScore /= totalWeight;
  fairlyValuedScore /= totalWeight;

  // Determine overall verdict
  let verdict = 'fairly valued';
  let confidence = 0;
  let reasoning = '';

  if (undervaluedScore > 0.5) {
    verdict = 'undervalued';
    confidence = Math.round(undervaluedScore * 100);
    reasoning = `${confidence}% of valuation metrics suggest the stock is undervalued`;
  } else if (overvaluedScore > 0.5) {
    verdict = 'overvalued';
    confidence = Math.round(overvaluedScore * 100);
    reasoning = `${confidence}% of valuation metrics suggest the stock is overvalued`;
  } else {
    verdict = 'fairly valued';
    confidence = Math.round(fairlyValuedScore * 100);
    reasoning = `Valuation metrics are mixed, suggesting the stock is fairly valued`;
  }

  return { verdict, confidence, reasoning };
}

// Generate combined interpretation string using EV/EBITDA and Cash Flow verdicts
function generateCombinedSummary(metrics, verdicts) {
  const evVerdictObj = verdicts.find(v => v.metric === 'EV/EBITDA');
  const cfVerdictObj = verdicts.find(v => v.metric === 'CashFlowMultiple');

  const evText = evVerdictObj ? evVerdictObj.verdict : 'insufficient data for EV/EBITDA';
  const cfText = cfVerdictObj ? cfVerdictObj.verdict : 'insufficient data for cash flow multiple';

  let summary = `EV/EBITDA suggests the stock is ${evText}, and the cash flow valuation range indicates it is ${cfText}.`;

  // Make the final phrasing nicer when both agree
  if (evVerdictObj && cfVerdictObj && evVerdictObj.verdict === cfVerdictObj.verdict) {
    summary = `Both EV/EBITDA and the cash flow valuation range indicate the stock is ${evVerdictObj.verdict}. Overall, this stock appears ${evVerdictObj.verdict} based on these metrics.`;
  }

  return summary;
}

// POST handler: accepts JSON body with either { ticker } OR raw numbers { ev, ebitda, operatingCashFlow, marketCap }
export async function POST(request) {
  try {
    const body = await request.json();

    let ticker = body.ticker;
    let data;

    // If ticker input is provided, resolve it first
    if (ticker && typeof ticker === 'string') {
      const resolution = await resolveTickerOrCompanyName(ticker, {
        exchange: body.exchange || null,
        provider: body.provider || 'auto'
      });

      if (!resolution.ticker) {
        return NextResponse.json({
          error: 'ticker_not_found',
          message: `Could not resolve "${ticker}" to a ticker symbol`
        }, { status: 404 });
      }

      ticker = resolution.ticker;
      data = await fetchFinancialData(ticker);
    } else if (body.ticker) {
      // Direct ticker provided
      data = await fetchFinancialData(body.ticker.toUpperCase());
      ticker = body.ticker.toUpperCase();
    } else {
      // Validate raw inputs
      const required = ['ev', 'ebitda', 'operatingCashFlow', 'marketCap'];
      for (const key of required) {
        if (body[key] === undefined || body[key] === null || isNaN(Number(body[key]))) {
          return NextResponse.json({ error: `Missing or invalid field: ${key}` }, { status: 400 });
        }
      }

      data = {
        ev: Number(body.ev),
        ebitda: Number(body.ebitda),
        operatingCashFlow: Number(body.operatingCashFlow),
        marketCap: Number(body.marketCap),
        totalAssets: Number(body.totalAssets) || 0,
        totalLiabilities: Number(body.totalLiabilities) || 0,
        netIncome: Number(body.netIncome) || 0,
        totalRevenue: Number(body.totalRevenue) || 0,
        companyName: body.companyName || null,
        sector: body.sector || null
      };
    }

    const { metrics, verdictScores } = calculateValuationMetrics(data);
    const overallValuation = calculateOverallValuation(verdictScores);
    const combinedSummary = generateCombinedSummary(metrics, verdictScores);

    const response = {
      ticker: ticker || null,
      companyName: data.companyName || null,
      sector: data.sector || null,
      rawData: {
        marketCap: data.marketCap,
        enterpriseValue: data.ev,
        netIncome: data.netIncome,
        revenue: data.totalRevenue,
        operatingCashFlow: data.operatingCashFlow,
        totalAssets: data.totalAssets,
        totalLiabilities: data.totalLiabilities
      },
      metrics,
      verdicts: verdictScores,
      overall: {
        verdict: overallValuation.verdict,
        confidence: overallValuation.confidence,
        reasoning: overallValuation.reasoning
      },
      interpretation: combinedSummary
    };

    // If AI is configured and metrics are insufficient, run AI analysis for POST as well
    try {
      const postNeedsAI = overallValuation && overallValuation.verdict === 'insufficient data'
        || (data && (!data.ebitda && !data.operatingCashFlow && !data.netIncome));

      if (postNeedsAI && isOpenAIConfigured()) {
        try {
          const aiAnalysis = await generateValuationAnalysis(ticker, data.companyName, response);
          response.aiAnalysis = aiAnalysis;
        } catch (aiErr) {
          console.error('AI analysis failed (POST):', aiErr.message);
          response.aiAnalysisError = aiErr.message;
        }
      }
    } catch (err) {
      console.error('AI fallback check failed:', err.message);
    }

    return NextResponse.json(response);
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function GET(request) {
  const { searchParams } = new URL(request.url);
  let input = searchParams.get('ticker');
  const includeAIAnalysis = searchParams.get('includeAI') === 'true';

  if (!input) {
    return NextResponse.json({ error: 'Ticker or company name is required' }, { status: 400 });
  }

  try {
    // Step 1: Resolve ticker or company name
    const resolution = await resolveTickerOrCompanyName(input, {
      exchange: searchParams.get('exchange') || null,
      provider: searchParams.get('provider') || 'auto',
      forceRefresh: searchParams.get('refresh') === 'true'
    });

    // Handle ambiguous matches
    if (resolution.confidence === 'ambiguous') {
      return NextResponse.json({
        error: 'ambiguous_ticker',
        message: 'Multiple matches found for your search',
        candidates: resolution.matches.map(m => ({
          ticker: m.ticker,
          name: m.name,
          exchange: m.exchange,
          confidence: m.confidence
        })),
        telemetry: resolution.telemetry
      }, { status: 400 });
    }

    // Handle not found
    if (!resolution.ticker) {
      // Log analytics event
      console.log('Symbol not found:', { input, timestamp: new Date().toISOString() });
      
      return NextResponse.json({
        error: 'ticker_not_found',
        message: `Could not resolve "${input}" to a ticker symbol`,
        suggestion: 'Try searching with a company ticker symbol (e.g., AAPL, NVDA) or a more specific company name',
        telemetry: resolution.telemetry
      }, { status: 404 });
    }

    const resolvedTicker = resolution.ticker;

    // Debug: Log what we resolved
    console.log(`Resolved "${input}" to ticker: "${resolvedTicker}"`, {
      resolvedFrom: resolution.resolvedFrom,
      confidence: resolution.confidence
    });

    // Step 2: Fetch financial data using resolved ticker
    let data;
    let priceHistory = null;
    
    data = await fetchFinancialData(resolvedTicker);
    // Try to fetch real-time price history if a provider is configured
    if (FINNHUB_API_KEY || ALPHA_VANTAGE_API_KEY) {
      const realPriceHistory = await fetchPriceHistory(resolvedTicker);
      if (realPriceHistory) {
        priceHistory = realPriceHistory;
      }
    }
    
    // If no price history from providers and demo data exists, use demo price history
    if (!priceHistory && hasDemoData(resolvedTicker)) {
      const demo = getDemoData(resolvedTicker);
      if (demo && demo.priceHistory) {
        priceHistory = demo.priceHistory;
      }
    }

    // If financial providers returned no usable metrics, fall back to demo financials when available
    const noFinancials = !data || (!data.marketCap && !data.ebitda && !data.operatingCashFlow && !data.netIncome);
    if (noFinancials && hasDemoData(resolvedTicker)) {
      const demo = getDemoData(resolvedTicker);
      if (demo && demo.rawData) {
        data = {
          ev: demo.rawData.enterpriseValue || demo.rawData.marketCap || 0,
          ebitda: demo.rawData.ebitda || (demo.rawData.netIncome ? demo.rawData.netIncome * 1.3 : 0),
          netIncome: demo.rawData.netIncome || 0,
          totalRevenue: demo.rawData.revenue || 0,
          operatingCashFlow: demo.rawData.operatingCashFlow || 0,
          marketCap: demo.rawData.marketCap || 0,
          totalAssets: demo.rawData.totalAssets || 0,
          totalLiabilities: demo.rawData.totalLiabilities || 0,
          companyName: demo.companyName || null,
          sector: demo.sector || null
        };

        // Ensure priceHistory is present
        priceHistory = priceHistory || demo.priceHistory || [];
        console.log(`Using demo financials for ${resolvedTicker} as live providers returned no data`);
      }
    }
    
    const { metrics, verdictScores } = calculateValuationMetrics(data);
    const overallValuation = calculateOverallValuation(verdictScores);
    const combinedSummary = generateCombinedSummary(metrics, verdictScores);

    const response = {
      ticker: resolvedTicker,
      companyName: data.companyName,
      sector: data.sector,
      priceHistory: priceHistory || [],
      rawData: {
        marketCap: data.marketCap,
        enterpriseValue: data.ev,
        netIncome: data.netIncome,
        revenue: data.totalRevenue,
        operatingCashFlow: data.operatingCashFlow,
        totalAssets: data.totalAssets,
        totalLiabilities: data.totalLiabilities
      },
      metrics,
      verdicts: verdictScores,
      overall: {
        verdict: overallValuation.verdict,
        confidence: overallValuation.confidence,
        reasoning: overallValuation.reasoning
      },
      interpretation: combinedSummary,
      telemetry: resolution.telemetry
    };

    // Step 3: Add AI analysis if requested OR if valuation data is insufficient
    const needsAI = overallValuation && overallValuation.verdict === 'insufficient data'
      || (data && (!data.ebitda && !data.operatingCashFlow && !data.netIncome));

    if ((includeAIAnalysis || needsAI) && isOpenAIConfigured()) {
      try {
        const aiAnalysis = await generateValuationAnalysis(
          resolvedTicker,
          data.companyName,
          response
        );
        response.aiAnalysis = aiAnalysis;
      } catch (aiError) {
        console.error('AI analysis failed:', aiError.message);
        response.aiAnalysisError = aiError.message;
      }
    }

    return NextResponse.json(response);
  } catch (error) {
    console.error('Valuation lookup error:', error.message);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
