/* global BigInt */
// src/App.js

// import polyfill for UUID
import './utils/crypto-polyfill';

import React, { useState, useEffect, useCallback } from 'react';
import { Chart, CategoryScale, LinearScale, BarElement } from 'chart.js';
import './App.css';
import { parseEther } from 'ethers'; // ethers v6 import
import { createClient } from './services/verdiktaClient';
import { fetchContracts } from './utils/contractManagementService';
import { modelProviderService } from './services/modelProviderService';
import { getNetworkConfig } from './utils/contractUtils';
import { DEFAULT_JURY_PRESET_KEY, juryPresetByKey } from './utils/juryPresets';
import {
  selectInjectedProvider,
  refreshDiscovery,
  walletEnvironment,
  withTimeout,
  explainWalletError,
  CONNECT_TIMEOUT_MS,
} from './utils/injectedProvider';
import RunQuery from './pages/RunQuery';
import JurySelection from './pages/JurySelection';
import QueryDefinition from './pages/QueryDefinition';
import Results from './pages/Results';
import ContractManagement from './pages/ContractManagement';
import Administration from './pages/Administration';
import { useAdmin } from './hooks/useAdmin';
import { ToastContainer, toast } from 'react-toastify';
import 'react-toastify/dist/ReactToastify.css';

// Initialize browser-compatible verdikta client
const { archiveService, manifestParser, logger } = createClient({
  logging: { level: 'info' }
});

// Register Chart.js components
Chart.register(CategoryScale, LinearScale, BarElement);

// Navigation constants
export const PAGES = {
  DEFINE_QUERY: 'DEFINE_QUERY',
  JURY_SELECTION: 'JURY_SELECTION',
  RUN: 'RUN',
  RESULTS: 'RESULTS',
  CONTRACT_MANAGEMENT: 'CONTRACT_MANAGEMENT',
  ADMINISTRATION: 'ADMINISTRATION'
};

const SERVER_URL = process.env.REACT_APP_SERVER_URL || 'http://localhost:5000';

// Default network from .env (used as fallback)
const DEFAULT_NETWORK = (process.env.REACT_APP_NETWORK || 'base_sepolia').toLowerCase();

// Helper function to get network label
const getNetworkLabel = (network) => {
  return network === 'base_sepolia' ? 'Base Sepolia Testnet' :
         network === 'base' ? 'Base Mainnet' :
         '';
};

// Static configuration mode settings
const STATIC_CONFIG_MODE = process.env.REACT_APP_STATIC_CONFIG_MODE === 'true';
const STATIC_CLASS_ID = parseInt(process.env.REACT_APP_STATIC_CLASS_ID) || 128;

// Simplified fetchQueryPackageDetails using verdikta client
const fetchQueryPackageDetails = async (cid) => {
  try {
    logger.info('Fetching query package:', cid);
    const baseUrl = SERVER_URL.endsWith('/') ? SERVER_URL.slice(0, -1) : SERVER_URL;
    const response = await fetch(`${baseUrl}/api/fetch/${cid}?isQueryPackage=true`);
    
    if (!response.ok) {
      const errorData = await response.json();
      throw new Error(errorData.details || `Failed to fetch query package: ${response.statusText}`);
    }

    const blob = await response.blob();
    logger.info('Received blob:', {
      size: blob.size,
      type: blob.type
    });

    // Use archiveService to extract files
    const files = await archiveService.extractArchive(blob);
    logger.info('Extracted files:', files.map(f => f.name));
    
    // Use manifestParser to parse the extracted content
    const result = await manifestParser.parse(files);
    logger.info('Parsed query package successfully');

    return result;
  } catch (error) {
    logger.error('Error fetching query package:', error);
    throw error;
  }
};

function App() {
  // Network selection state - initialize from localStorage or default
  const [selectedNetwork, setSelectedNetwork] = useState(() => {
    const savedNetwork = localStorage.getItem('selectedNetwork');
    return savedNetwork || DEFAULT_NETWORK;
  });

  // Derived network label
  const NETWORK_LABEL = getNetworkLabel(selectedNetwork);

  // Navigation state
  const [currentPage, setCurrentPage] = useState(PAGES.DEFINE_QUERY);
  
  // Query Definition state
  const [queryText, setQueryText] = useState('');
  const [supportingFiles, setSupportingFiles] = useState([]);
  const [ipfsCids, setIpfsCids] = useState([]);
  const [cidInput, setCidInput] = useState('');

  // Outcomes state
  const [outcomeLabels, setOutcomeLabels] = useState(['True', 'False']);
  
  // Arbiter jury setting: the jury (K/M/N/P/timeout) and beacon flag every request carries.
  // The v2 aggregator has no jury size of its own. Default Small, 6/5/4/3, 900 s.
  const [juryPresetKey, setJuryPresetKey] = useState(() => {
    const saved = localStorage.getItem('juryPreset');
    return juryPresetByKey(saved || DEFAULT_JURY_PRESET_KEY).key;
  });
  const handleJuryPresetChange = (key) => {
    const preset = juryPresetByKey(key);
    setJuryPresetKey(preset.key);
    localStorage.setItem('juryPreset', preset.key);
  };
  const juryPreset = juryPresetByKey(juryPresetKey);

  // Jury Selection state
  const [iterations, setIterations] = useState(1);
  // Starting juror, shown until the selected class's model list loads. The list
  // then replaces any model the class does not offer (see the model-loading
  // effect below), so this must name a model class 128 lists: a retired model
  // here would be preselected whenever the class map cannot be loaded.
  const [juryNodes, setJuryNodes] = useState([{
    provider: 'OpenAI',
    model: 'gpt-5.2-2025-12-11',
    runs: 1,
    weight: 1.0,
    id: Date.now()
  }]);
  
  // Dynamic model selection state
  const [availableModels, setAvailableModels] = useState({});
  const [classInfo, setClassInfo] = useState(null);
  const [isLoadingModels, setIsLoadingModels] = useState(false);
  const [modelError, setModelError] = useState(null);
  
  // Results state
  const [resultCid, setResultCid] = useState('');
  const [justification, setJustification] = useState(
    "Based on the provided query and supporting documentation, the AI Jury has reached the following conclusion:\n\n" +
    "The majority opinion (60%) favors Outcome 2, with a significant minority (40%) supporting Outcome 1. " +
    "This decision was reached after careful consideration of all submitted evidence and multiple rounds of deliberation. " +
    "Key factors influencing this decision include...\n\n" +
    "The jury particularly noted the strength of arguments presented in supporting document A, while also considering " +
    "the counterpoints raised in document B. The final distribution of opinions reflects both the complexity of the " +
    "issue and the relative weight of evidence presented."
  );
  const [outcomes, setOutcomes] = useState([400000, 600000]);

  // Additional results state
  const [lookupCid, setLookupCid] = useState('');
  const [loadingResults, setLoadingResults] = useState(false);

  // Other state declarations
  const [currentCid, setCurrentCid] = useState('');
  // For Run page – we use "approval" so the new method is used seamlessly
  const [selectedMethod, setSelectedMethod] = useState('approval');
  const [queryPackageFile, setQueryPackageFile] = useState(null);
  const [queryPackageCid, setQueryPackageCid] = useState('');
  const [isConnected, setIsConnected] = useState(false);
  const [walletAddress, setWalletAddress] = useState('');
  const [contractAddress, setContractAddress] = useState('');

  // Check if connected wallet is an admin
  const { isAdmin } = useAdmin(walletAddress);
  
  // Decoupled class selection - no longer tied to contract
  // In static config mode, use the static class ID and prevent changes
  const [selectedClassId, setSelectedClassId] = useState(STATIC_CONFIG_MODE ? STATIC_CLASS_ID : 128);
  const [overrideClassInfo, setOverrideClassInfo] = useState(null);
  
  // Handle class selection (including override classes)
  const handleClassSelect = (classId, overrideInfo = null) => {
    // In static config mode, ignore class selection changes
    if (STATIC_CONFIG_MODE) {
      console.log('🎯 App.js handleClassSelect ignored in static config mode');
      return;
    }
    console.log('🎯 App.js handleClassSelect called with:', classId, overrideInfo);
    setSelectedClassId(classId);
    setOverrideClassInfo(overrideInfo);
  };
  const [transactionStatus, setTransactionStatus] = useState('');
  // The aggregator round Run Query is driving (phase timeline) and, when the page stopped
  // driving it without a result, what happened. Kept here, like the status above, so it
  // survives a visit to another tab while the round runs.
  const [runRoundInfo, setRunRoundInfo] = useState(null);
  const [resultTimestamp, setResultTimestamp] = useState('');
  const [uploadProgress, setUploadProgress] = useState(0);
  const [packageDetails, setPackageDetails] = useState(null);
  const [hyperlinks, setHyperlinks] = useState([]);
  const [linkInput, setLinkInput] = useState('');
  const [contractOptions, setContractOptions] = useState([]);
  const [isLoadingContracts, setIsLoadingContracts] = useState(true);
  const [prevPage, setPrevPage] = useState(null);

  // Default aggregator parameters
  const ALPHA = 500;
  // Max per-arbiter fee, in ETH (arbiters are paid in ETH, not LINK). A typical arbiter
  // fee is ~0.0001 ETH; the aggregator's maxOracleFee ceiling (0.0004 ETH) clamps anything
  // higher, so this sits safely under it. The v2 aggregator's worst-case prepay is
  //   maxTotalFee(maxFee, minFee, withBeacons, K, P)
  //     = max(eff, minFee) * (K + K * bonusFactor / 10 [+ beacon quorum]) + eff * (draw 2 + promote 1)
  // with eff = min(maxFee, maxOracleFee) and K the request's jury (P is ignored). With the
  // Small jury (K = 6), bonusFactor = 10 and no floor or beacons:
  // 0.0001 * 12 + 0.0001 * 3 = 0.0015 ETH (the contracts deployed before the bonus factor
  // escrow K + 3 * P: 0.0001 * 15 + 0.0001 * 3 = 0.0018 ETH). The draw and promote rewards (3 fees) come back
  // to the user's prepay credit when the page's wallet makes those calls (the draw reward
  // only within 30 s of the request).
  const MAX_FEE = parseEther("0.0001"); // returns a bigint
  // Fee floor (v2): every juror (and beacon) is paid at least this. 0 = no floor.
  const MIN_FEE = 0n;
  const BASE_FEE_PCT = 1; // 1%
  const ESTIMATED_BASE_COST = MAX_FEE * BigInt(BASE_FEE_PCT) / 100n; // Using native BigInt arithmetic
  const MAX_FEE_SCALING_FACTOR = 10;
  // Beacon stage before the draw (v2), from the jury setting (on for Jumbo). Off: one
  // drawJury call draws the jury. On: the first drawJury starts the beacon stage and a
  // second draws, and the quorum's beacons are paid too.
  const WITH_BEACONS = juryPreset.withBeacons;
  // The request's jury: K drawn, M promoted, N counted, P clustered, timeout (s from the draw)
  const JURY = juryPreset.jury;

  // Handle network change
  const handleNetworkChange = async (newNetwork) => {
    console.log('Switching network to:', newNetwork);
    setSelectedNetwork(newNetwork);
    localStorage.setItem('selectedNetwork', newNetwork);
    toast.info(`Switched to ${getNetworkLabel(newNetwork)}`);

    // If wallet is connected, prompt the wallet to switch networks
    const injected = selectInjectedProvider();
    if (isConnected && injected) {
      try {
        const targetNetwork = getNetworkConfig(newNetwork);

        await injected.request({
          method: 'wallet_switchEthereumChain',
          params: [{ chainId: targetNetwork.chainIdHex }],
        });
        console.log('MetaMask network switched successfully');
      } catch (switchError) {
        // Error code 4902 means the chain hasn't been added to MetaMask yet
        if (switchError.code === 4902) {
          try {
            const targetNetwork = getNetworkConfig(newNetwork);

            await injected.request({
              method: 'wallet_addEthereumChain',
              params: [{
                chainId: targetNetwork.chainIdHex,
                chainName: targetNetwork.name,
                nativeCurrency: targetNetwork.nativeCurrency,
                rpcUrls: [targetNetwork.rpcUrl],
                blockExplorerUrls: [targetNetwork.explorer],
              }],
            });
            console.log('Network added to MetaMask and switched');
          } catch (addError) {
            console.error('Failed to add network to MetaMask:', addError);
            toast.warning('Please manually switch your wallet network to ' + getNetworkLabel(newNetwork));
          }
        } else if (switchError.code === 4001) {
          // User rejected the request
          console.log('User rejected network switch');
          toast.info('Network changed in app. Please switch your wallet manually if needed.');
        } else {
          console.error('Failed to switch MetaMask network:', switchError);
          toast.warning('Please manually switch your wallet network to ' + getNetworkLabel(newNetwork));
        }
      }
    }
  };

  // Function to load contracts - wrapping in useCallback to prevent infinite re-renders
  const loadContracts = useCallback(async (updatedContracts) => {
    setIsLoadingContracts(true);
    try {
      let allContracts = [];

      // If contracts are passed directly, use them instead of fetching
      if (updatedContracts && Array.isArray(updatedContracts)) {
        allContracts = updatedContracts;
      } else {
        // Fetch contracts (public endpoint, no auth needed)
        allContracts = await fetchContracts();
      }

      // Filter contracts by selected network
      const filteredContracts = allContracts.filter(c => {
        // If contract has no network field, default to selected network for backward compatibility
        const contractNetwork = c.network || selectedNetwork;
        return contractNetwork === selectedNetwork;
      });

      // Map to contract options (address and name only for dropdown)
      const contractOptions = filteredContracts.map(c => ({
        address: c.address,
        name: c.name,
        network: c.network
      }));

      setContractOptions(contractOptions);

      if (contractOptions.length > 0) {
        const isManage = contractAddress === "manage";
        const stillValid = contractOptions.some(
          o => o.address.toLowerCase() === (contractAddress || '').toLowerCase()
        );
        // Re-select the first contract when nothing is chosen OR the current selection
        // isn't valid for the selected network (e.g. right after a network switch, when
        // a mainnet address would otherwise linger while only testnet contracts apply).
        // "manage" is intentionally left untouched here — the dedicated reset effect
        // handles it so Contract-Management navigation isn't interrupted.
        if (!contractAddress || (!isManage && !stillValid)) {
          setContractAddress(contractOptions[0].address);
        }
      } else {
        console.warn(`No contracts found for network: ${selectedNetwork}`);
      }
    } catch (error) {
      console.error('Failed to load contracts:', error);
      const CONTRACT_ADDRESSES = (process.env.REACT_APP_CONTRACT_ADDRESSES || '').split(',');
      const CONTRACT_NAMES = (process.env.REACT_APP_CONTRACT_NAMES || '').split(',');

      const fallbackOptions = CONTRACT_ADDRESSES.map((address, index) => {
        return {
          address,
          name: CONTRACT_NAMES[index] || `Contract ${index + 1}`,
          network: selectedNetwork
        };
      // Only real addresses: .env.example holds placeholders until the v2 aggregator is deployed.
      }).filter(c => /^0x[0-9a-fA-F]{40}$/.test((c.address || '').trim()));

      setContractOptions(fallbackOptions);
      if (fallbackOptions.length > 0) {
        if (!contractAddress) {
            setContractAddress(fallbackOptions[0].address);
        }
      }
      toast.error('Failed to load contracts from server. Using fallback values.');
    } finally {
      setIsLoadingContracts(false);
    }
  }, [contractAddress, selectedNetwork]);

  // Load contracts from API on mount
  useEffect(() => {
    loadContracts();
  }, [loadContracts]);

  // Load available models when selected class changes
  useEffect(() => {
    const loadModels = async () => {
      if (!selectedClassId) return;
      
      console.log('🔄 Loading models for class:', selectedClassId, 'Override info:', overrideClassInfo);
      
      setIsLoadingModels(true);
      setModelError(null);
      
      try {
        // Use the updated service method that handles overrides
        const modelData = await modelProviderService.getProviderModels(selectedClassId, overrideClassInfo);
        
        console.log('📊 Model data loaded:', modelData);
        
        setAvailableModels(modelData.providerModels);
        setClassInfo(modelData.classInfo);
        
        // If this is an empty/error class, show a warning
        if (modelData.isEmpty) {
          if (modelData.classInfo.error) {
            setModelError(modelData.classInfo.error);
            toast.warning(`Class ${selectedClassId}: ${modelData.classInfo.error}`);
          } else if (modelData.classInfo.status === 'EMPTY') {
            setModelError(`Class ${selectedClassId} is empty and has no available models.`);
            toast.warning(`Class ${selectedClassId} is empty and has no available models.`);
          }
        }
        
        // Update jury nodes to use available models if current selection is invalid
        if (!modelData.isEmpty && Object.keys(modelData.providerModels).length > 0) {
          setJuryNodes(prevNodes => {
            let updatedNodes = prevNodes.map(node => {
              const availableProviders = Object.keys(modelData.providerModels);
              
              // If current provider is not available, switch to first available
              if (!availableProviders.includes(node.provider)) {
                const newProvider = availableProviders[0];
                const newModel = modelProviderService.getDefaultModel(newProvider, modelData.providerModels);
                return {
                  ...node,
                  provider: newProvider,
                  model: newModel
                };
              }
              
              // If current model is not available for the provider, switch to first available model
              const availableModels = modelData.providerModels[node.provider];
              if (!availableModels || !availableModels.includes(node.model)) {
                const newModel = modelProviderService.getDefaultModel(node.provider, modelData.providerModels);
                return {
                  ...node,
                  model: newModel
                };
              }
              
              return node;
            });

            // Enforce max panel size limit
            if (modelData.classInfo.limits?.max_panel_size) {
              const maxModels = modelData.classInfo.limits.max_panel_size;
              if (updatedNodes.length > maxModels) {
                console.warn(`Trimming jury nodes to max limit: ${maxModels}`);
                updatedNodes = updatedNodes.slice(0, maxModels);
              }
            }

            // Enforce max runs limit for each node
            if (modelData.classInfo.limits?.max_no_counts) {
              const maxRuns = modelData.classInfo.limits.max_no_counts;
              updatedNodes = updatedNodes.map(node => ({
                ...node,
                runs: Math.min(node.runs, maxRuns)
              }));
            }

            return updatedNodes;
          });

          // Enforce max iterations limit
          if (modelData.classInfo.limits?.max_iterations) {
            const maxIterations = modelData.classInfo.limits.max_iterations;
            setIterations(prev => {
              if (prev > maxIterations) {
                console.warn(`Trimming iterations to max limit: ${maxIterations}`);
                return maxIterations;
              }
              return prev;
            });
          }
        }
        
      } catch (error) {
        console.error('Error loading models:', error);
        setModelError(error.message);
        setAvailableModels({});
        setClassInfo({ id: selectedClassId, status: 'ERROR', error: error.message });
        toast.error(`Failed to load models for class ${selectedClassId}: ${error.message}`);
      } finally {
        setIsLoadingModels(false);
      }
    };

    loadModels();
  }, [selectedClassId, overrideClassInfo]);

  // Reset dropdown after returning from Contract Management
  useEffect(() => {
    if (currentPage !== PAGES.CONTRACT_MANAGEMENT && contractAddress === "manage" && contractOptions.length > 0) {
      setContractAddress(contractOptions[0].address);
      // Class selection is now independent of contract selection
    }
    
    // Refresh contracts when returning from Contract Management page
    if (currentPage !== PAGES.CONTRACT_MANAGEMENT && prevPage === PAGES.CONTRACT_MANAGEMENT) {
      loadContracts();
    }
  }, [currentPage, contractAddress, contractOptions, loadContracts, prevPage]);

  // Track previous page for detecting navigation from Contract Management
  useEffect(() => {
    setPrevPage(currentPage);
  }, [currentPage]);

  // Fetch package details when currentCid changes
  useEffect(() => {
    if (currentCid) {
      console.log('Fetching package details for CID:', currentCid);
      setTransactionStatus('Loading query package details...');
      fetchQueryPackageDetails(currentCid)
        .then(details => {
          console.log('Fetched package details:', details);
          setPackageDetails(details);
          setTransactionStatus('');
        })
        .catch(error => {
          console.error('Failed to load query package:', error);
          setTransactionStatus('Failed to load query package details');
        });
    }
  }, [currentCid]);

  // Wallet connect UX state: pending flag (button feedback) + last structured
  // error (persistent notice under the header with diagnostics).
  const [walletConnecting, setWalletConnecting] = useState(false);
  const [walletError, setWalletError] = useState(null);
  const [showWalletDiag, setShowWalletDiag] = useState(false);

  const connectWallet = async () => {
    if (walletConnecting) return;
    setWalletConnecting(true);
    setWalletError(null);
    const env = walletEnvironment();
    // Always log — a screenshot of the console is the cheapest bug report.
    console.info('[wallet] connect attempt', env);
    try {
      // EIP-6963 discovery first so MetaMask is used even when another
      // extension (Brave Wallet, Phantom, Coinbase…) overwrote window.ethereum.
      await refreshDiscovery();
      const ethereum = selectInjectedProvider();
      if (!ethereum) {
        const err = new Error('No wallet extension detected.');
        err.code = 'VERDIKTA_NO_PROVIDER';
        throw err;
      }
      // Bounded: a wallet that never answers (hidden prompt, stuck extension)
      // must surface as an error rather than an eternal silence.
      const accounts = await withTimeout(
        ethereum.request({ method: 'eth_requestAccounts' }),
        CONNECT_TIMEOUT_MS,
        'eth_requestAccounts'
      );
      console.log('Accounts:', accounts);
      if (!accounts || accounts.length === 0) throw new Error('Wallet returned no accounts.');
      const address = accounts[0];
      setWalletAddress(address);
      setIsConnected(true);
      console.info('[wallet] connected', { address });
      if (typeof ethereum.on === 'function') {
        ethereum.on('accountsChanged', (accounts) => {
          if (accounts.length === 0) {
            setIsConnected(false);
            setWalletAddress('');
          } else {
            setWalletAddress(accounts[0]);
          }
        });
      }
    } catch (error) {
      const explained = explainWalletError(error, env);
      console.error('[wallet] connect failed:', error, explained);
      setWalletError(explained);
      toast.error(explained.message, { autoClose: 8000 });
    } finally {
      setWalletConnecting(false);
    }
  };

  const renderWalletNotice = () => {
    if (isConnected || !walletError) return null;
    return (
      <div className="wallet-notice" role="alert">
        <div className="wallet-notice-text">
          <strong>{walletError.message}</strong>
          {walletError.hint && <span className="wallet-notice-hint">{walletError.hint}</span>}
          <span className="wallet-notice-actions">
            {walletError.link && (
              <a href={walletError.link.href} target="_blank" rel="noopener noreferrer">
                {walletError.link.label}
              </a>
            )}
            <button type="button" className="link-button" onClick={() => setShowWalletDiag(d => !d)}>
              {showWalletDiag ? 'Hide details' : 'Show details'}
            </button>
          </span>
          {showWalletDiag && (
            <pre className="wallet-notice-diag">{JSON.stringify(walletEnvironment(), null, 2)}</pre>
          )}
        </div>
        <button
          type="button"
          className="wallet-notice-dismiss"
          aria-label="Dismiss"
          onClick={() => { setShowWalletDiag(false); setWalletError(null); }}
        >
          ×
        </button>
      </div>
    );
  };

  const renderHeader = () => (
    <header className="app-header">
      <div className="brand">
        <div className="brand-title">Verdikta Playground</div>
        <div className="brand-subtitle">
          <select
            value={selectedNetwork}
            onChange={(e) => handleNetworkChange(e.target.value)}
            className="network-selector"
            style={{
              backgroundColor: 'transparent',
              border: '1px solid rgba(255, 255, 255, 0.3)',
              borderRadius: '4px',
              padding: '4px 8px',
              fontSize: '13px',
              color: '#fff',
              cursor: 'pointer',
              outline: 'none'
            }}
          >
            <option value="base" style={{ backgroundColor: '#1a1a1a', color: '#fff' }}>
              Base Mainnet
            </option>
            <option value="base_sepolia" style={{ backgroundColor: '#1a1a1a', color: '#fff' }}>
              Base Sepolia Testnet
            </option>
          </select>
        </div>
      </div>
      <nav className="main-nav">
        <button
          className={currentPage === PAGES.DEFINE_QUERY ? 'active' : ''}
          onClick={() => setCurrentPage(PAGES.DEFINE_QUERY)}
        >
          Define Query
        </button>
        <button
          className={currentPage === PAGES.JURY_SELECTION ? 'active' : ''}
          onClick={() => setCurrentPage(PAGES.JURY_SELECTION)}
        >
          Jury Selection
        </button>
        <button
          className={currentPage === PAGES.RUN ? 'active' : ''}
          onClick={() => setCurrentPage(PAGES.RUN)}
        >
          Run
        </button>
        <button
          className={currentPage === PAGES.RESULTS ? 'active' : ''}
          onClick={() => setCurrentPage(PAGES.RESULTS)}
        >
          Results
        </button>
        {isAdmin && (
          <button
            className={currentPage === PAGES.ADMINISTRATION ? 'active' : ''}
            onClick={() => setCurrentPage(PAGES.ADMINISTRATION)}
          >
            Admin
          </button>
        )}
      </nav>
      <div className="contract-wallet-section">
        <div className="contract-selector">
          <select
            value={contractAddress}
            onChange={(e) => {
              if (e.target.value === "manage") {
                setCurrentPage(PAGES.CONTRACT_MANAGEMENT);
                setContractAddress("manage");
              } else {
                const selectedAddr = e.target.value;
                setContractAddress(selectedAddr);
                // Class selection is now decoupled from contract selection
              }
            }}
            className="contract-select"
            disabled={isLoadingContracts}
          >
            {isLoadingContracts ? (
              <option>Loading contracts...</option>
            ) : contractOptions.length === 0 ? (
              <option value="">No contracts available</option>
            ) : (
              <>
                {contractOptions.map((contract) => (
                  <option key={contract.address} value={contract.address}>
                    {contract.name}
                  </option>
                ))}
                {/* Hide Manage Contracts option in static config mode */}
                {!STATIC_CONFIG_MODE && (
                  <>
                    <option disabled style={{ borderTop: '1px solid #444', margin: '0', padding: '0', height: '1px', opacity: '0.5', overflow: 'hidden' }}>
                      ──────────
                    </option>
                    <option value="manage">Manage Contracts</option>
                  </>
                )}
              </>
            )}
          </select>
          {/* Hide add button in static config mode, but keep refresh button */}
          {!STATIC_CONFIG_MODE && contractOptions.length === 0 && !isLoadingContracts && (
            <button
              className="small-button"
              onClick={() => setCurrentPage(PAGES.CONTRACT_MANAGEMENT)}
              title="Add contracts"
            >
              +
            </button>
          )}
          {/* Always show refresh button - users should be able to refresh the contract list */}
          <button
            className="small-button refresh-button"
            onClick={loadContracts}
            title="Refresh contracts"
            disabled={isLoadingContracts}
          >
            ↻
          </button>
        </div>
        <div className="wallet-connection">
          {isConnected ? (
            <div className="wallet-info">
              <span className="wallet-address">{walletAddress.slice(0, 6)}...{walletAddress.slice(-4)}</span>
              <span className="connection-status">Connected</span>
            </div>
          ) : (
            <button
              className="connect-wallet"
              onClick={connectWallet}
              disabled={walletConnecting}
              aria-busy={walletConnecting}
              title={walletConnecting ? 'Waiting for your wallet — check for a wallet prompt' : 'Connect your wallet'}
            >
              {walletConnecting ? 'Connecting… check your wallet' : 'Connect Wallet'}
            </button>
          )}
        </div>
      </div>
      {renderWalletNotice()}
    </header>
  );

  const renderJurySelection = () => (
    <JurySelection
      outcomeLabels={outcomeLabels}
      juryNodes={juryNodes}
      setJuryNodes={setJuryNodes}
      iterations={iterations}
      setIterations={setIterations}
      setCurrentPage={setCurrentPage}
      setSelectedMethod={setSelectedMethod}
      // Dynamic model props
      availableModels={availableModels}
      classInfo={classInfo}
      isLoadingModels={isLoadingModels}
      modelError={modelError}
      selectedClassId={selectedClassId}
      onClassSelect={handleClassSelect}
      overrideClassInfo={overrideClassInfo}
      staticConfigMode={STATIC_CONFIG_MODE}
      juryPresetKey={juryPresetKey}
      onJuryPresetChange={handleJuryPresetChange}
    />
  );

  return (
    <div className="app">
      {renderHeader()}
      <main className="content">
        {currentPage === PAGES.DEFINE_QUERY && (
          <QueryDefinition
            queryText={queryText}
            setQueryText={setQueryText}
            outcomeLabels={outcomeLabels}
            setOutcomeLabels={setOutcomeLabels}
            supportingFiles={supportingFiles}
            setSupportingFiles={setSupportingFiles}
            ipfsCids={ipfsCids}
            setIpfsCids={setIpfsCids}
            cidInput={cidInput}
            setCidInput={setCidInput}
            hyperlinks={hyperlinks}
            setHyperlinks={setHyperlinks}
            linkInput={linkInput}
            setLinkInput={setLinkInput}
            setCurrentPage={setCurrentPage}
            classInfo={classInfo}
            selectedClassId={selectedClassId}
            onClassSelect={handleClassSelect}
            isLoadingModels={isLoadingModels}
            modelError={modelError}
            overrideClassInfo={overrideClassInfo}
            staticConfigMode={STATIC_CONFIG_MODE}
          />
        )}
        {currentPage === PAGES.JURY_SELECTION && renderJurySelection()}
        {currentPage === PAGES.RUN && (
          <RunQuery
            queryText={queryText}
            outcomeLabels={outcomeLabels}
            supportingFiles={supportingFiles}
            ipfsCids={ipfsCids}
            juryNodes={juryNodes}
            iterations={iterations}
            selectedMethod={selectedMethod}
            setSelectedMethod={setSelectedMethod}
            queryPackageFile={queryPackageFile}
            setQueryPackageFile={setQueryPackageFile}
            queryPackageCid={queryPackageCid}
            setQueryPackageCid={setQueryPackageCid}
            isConnected={isConnected}
            setIsConnected={setIsConnected}
            walletAddress={walletAddress}
            setWalletAddress={setWalletAddress}
            contractAddress={contractAddress}
            transactionStatus={transactionStatus}
            setTransactionStatus={setTransactionStatus}
            roundInfo={runRoundInfo}
            setRoundInfo={setRunRoundInfo}
            loadingResults={loadingResults}
            setLoadingResults={setLoadingResults}
            uploadProgress={uploadProgress}
            setUploadProgress={setUploadProgress}
            setCurrentCid={setCurrentCid}
            setPackageDetails={setPackageDetails}
            setResultCid={setResultCid}
            setJustification={setJustification}
            setOutcomes={setOutcomes}
            setResultTimestamp={setResultTimestamp}
            setCurrentPage={setCurrentPage}
            hyperlinks={hyperlinks}
            setOutcomeLabels={setOutcomeLabels}
            // Pass new aggregator parameters:
            alpha={ALPHA}
            maxFee={MAX_FEE}
            minFee={MIN_FEE}
            estimatedBaseCost={ESTIMATED_BASE_COST}
            maxFeeBasedScalingFactor={MAX_FEE_SCALING_FACTOR}
            withBeacons={WITH_BEACONS}
            jury={JURY}
            selectedClassId={selectedClassId}
            selectedNetwork={selectedNetwork}
          />
        )}
        {currentPage === PAGES.RESULTS && (
          <Results
            queryText={queryText}
            outcomeLabels={outcomeLabels}
            outcomes={outcomes}
            justification={justification}
            resultCid={resultCid}
            setResultCid={setResultCid}
            lookupCid={lookupCid}
            setLookupCid={setLookupCid}
            loadingResults={loadingResults}
            resultTimestamp={resultTimestamp}
            packageDetails={packageDetails}
            currentCid={currentCid}
            setCurrentPage={setCurrentPage}
            setJustification={setJustification}
            setOutcomes={setOutcomes}
            setResultTimestamp={setResultTimestamp}
            setOutcomeLabels={setOutcomeLabels}
          />
        )}
        {/* Hide Contract Management page in static config mode */}
        {currentPage === PAGES.CONTRACT_MANAGEMENT && !STATIC_CONFIG_MODE && (
          <ContractManagement onContractsUpdated={loadContracts} walletAddress={walletAddress} />
        )}
        {/* Administration page - only accessible to admins */}
        {currentPage === PAGES.ADMINISTRATION && isAdmin && (
          <Administration
            walletAddress={walletAddress}
            onNavigateToContractManagement={() => setCurrentPage(PAGES.CONTRACT_MANAGEMENT)}
          />
        )}
      </main>
      <ToastContainer position="bottom-right" />
    </div>
  );
}

export default App;

