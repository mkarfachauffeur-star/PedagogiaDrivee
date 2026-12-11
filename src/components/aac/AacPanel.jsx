import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { App } from '@capacitor/app'
import {
  Building2,
  CloudLightning,
  CloudRain,
  Gauge,
  Moon,
  Mountain,
  Route,
  TrafficCone,
  Trees,
} from 'lucide-react'
import {
  addAacPedagogicalAppointment,
  appendAacTripPoints,
  cancelAacTrip,
  completeAacTrip,
  getAacBundle,
  getAacTripPoints,
  getActiveAacTrip,
  markAacCompleted,
  saveAacTripDetails,
  startAacTrip,
  updateAacStartDate,
  uploadAacFfi,
  upsertAacRvp,
} from '../../services/aac'
import { listTeachers } from '../../services/teachers'
import {
  AAC_DRIVING_CONDITIONS,
  AAC_MAX_RVP_COUNT,
  AAC_REQUIRED_RVP_COUNT,
  ageOnDate,
  countMandatoryRvpCompleted,
  examEligibleDate,
  drivingConditionLabel,
  formatDateFr,
  rvpRequirementLabel,
  statusLabel,
} from '../../lib/aacRules'
import {
  acquireAccuratePosition,
  canOpenLocationSettings,
  classifyLocationError,
  formatKm,
  flushNativeTripPoints,
  inspectLocationAccess,
  LOCATION_STATUS_MESSAGES,
  measureTrack,
  openLocationSettings,
  requestLocationAccess,
  traceGpsAwait,
  watchPosition,
} from '../../lib/geolocation'
import { createDistanceTracker } from '../../lib/gpsDistance'
import AacJourneyCard from './AacJourneyCard'

function formatDuration(seconds) {
  const s = Math.max(0, Number(seconds) || 0)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}min`
  return `${m} min ${String(sec).padStart(2, '0')}s`
}

/**
 * Panneau AAC partagé (élève lecture + staff édition).
 * @param {'student'|'staff'} mode
 */
export default function AacPanel({
  studentId,
  organizationId,
  mode = 'student',
  birthDate = null,
  userId = null,
  senderName = null,
  showTrips = true,
  showRvp = true,
  lockedTeacher = null,
  readOnly = false,
}) {
  const isStaff = mode === 'staff'
  // Auto-école consultée sans droit de saisie (gérant ayant un secrétariat) : tout est affiché, rien n'est modifiable.
  const canEdit = isStaff && !readOnly
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [bundle, setBundle] = useState(null)
  const [teachers, setTeachers] = useState([])
  const [startDateDraft, setStartDateDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [livePoints, setLivePoints] = useState([])
  const [liveKm, setLiveKm] = useState(0)
  const [elapsed, setElapsed] = useState(0)
  const [tracking, setTracking] = useState(false)
  const [stopBusy, setStopBusy] = useState(false)
  const [lastTripSummary, setLastTripSummary] = useState(null)
  const [gpsStatus, setGpsStatus] = useState('prompt')
  const [locationScope, setLocationScope] = useState('')
  const [lastAccuracy, setLastAccuracy] = useState(null)
  const [mandatoryRvp, setMandatoryRvp] = useState([])
  const [extraRvp, setExtraRvp] = useState([])
  const [drivingConditions, setDrivingConditions] = useState([])
  const watchRef = useRef(null)
  const tickRef = useRef(null)
  const flushLoopRef = useRef(null)
  const wakeLockRef = useRef(null)
  const pointBufferRef = useRef([])
  const pointsRef = useRef([])
  const activeTripRef = useRef(null)
  const startTokenRef = useRef(0)
  const stopLockRef = useRef(false)
  const seqRef = useRef(0)
  const trackerRef = useRef(null)
  const sessionTripRef = useRef(null)
  const resumingRef = useRef(false)
  const resumeTrackingRef = useRef(async () => {})
  const flushPointsRef = useRef(async () => {})
  const aliveRef = useRef(true)
  const hasBundleRef = useRef(false)
  const studentIdRef = useRef(studentId)
  studentIdRef.current = studentId
  const organizationIdRef = useRef(organizationId)
  const detailsRef = useRef({ mandatoryRvp: [], extraRvp: [], drivingConditions: [] })
  organizationIdRef.current = organizationId
  detailsRef.current = { mandatoryRvp, extraRvp, drivingConditions }

  const reload = useCallback(async () => {
    if (!studentId) return
    if (!hasBundleRef.current) setLoading(true)
    setError('')
    const { bundle: next, error: loadError } = await getAacBundle(studentId)
    // Une réponse arrivée après un changement d'élève ne doit jamais s'afficher sous le mauvais nom.
    if (studentIdRef.current !== studentId) return
    if (loadError) setError(loadError.message || 'Chargement impossible.')
    setBundle(next)
    hasBundleRef.current = Boolean(next)
    setStartDateDraft(next?.profile?.startedAt || '')
    setLoading(false)
    const active = next?.activeTrip
    if (!isStaff && active?.id && sessionTripRef.current !== active.id && !watchRef.current) {
      sessionTripRef.current = active.id
      await resumeTrackingRef.current(active)
    }
  }, [studentId, isStaff])

  useEffect(() => {
    void reload()
  }, [reload])

  // Côté auto-école, les kilomètres se mettent à jour quand l'élève termine un trajet :
  // on recharge toutes les minutes tant que la page est affichée, et au retour sur l'onglet.
  useEffect(() => {
    if (!isStaff) return undefined
    const refreshIfVisible = () => {
      if (document.visibilityState === 'visible') void reload()
    }
    const timer = window.setInterval(refreshIfVisible, 60000)
    document.addEventListener('visibilitychange', refreshIfVisible)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refreshIfVisible)
    }
  }, [isStaff, reload])

  useEffect(() => {
    if (!isStaff) return
    void listTeachers().then(({ teachers: rows }) => setTeachers(rows || []))
  }, [isStaff])

  useEffect(() => {
    if (bundle?.activeTrip) activeTripRef.current = bundle.activeTrip
  }, [bundle?.activeTrip])

  useEffect(() => {
    if (isStaff) return undefined
    let cancelled = false
    void inspectLocationAccess().then((access) => {
      if (cancelled || activeTripRef.current) return
      setGpsStatus(access.status === 'granted' ? 'ready' : access.status)
    })
    return () => {
      cancelled = true
    }
  }, [isStaff])

  useEffect(() => () => {
    aliveRef.current = false
    const watch = watchRef.current
    if (watch?.detach) watch.detach()
    else watch?.stop?.()
    if (tickRef.current) clearInterval(tickRef.current)
    if (flushLoopRef.current) clearInterval(flushLoopRef.current)
    void wakeLockRef.current?.release?.()
  }, [])

  useEffect(() => {
    let removed = false
    let handle = null
    void App.addListener('appStateChange', ({ isActive }) => {
      const trip = activeTripRef.current
      if (!trip?.id) return
      if (isActive) {
        void holdScreenAwake()
        if (!watchRef.current && activeTripRef.current) {
          void resumeTrackingRef.current(activeTripRef.current)
          return
        }
        void flushNativeTripPoints()
        setGpsStatus('tracking')
        return
      }
      void flushPointsRef.current(trip.id, organizationIdRef.current || trip.organizationId)
      setGpsStatus('background')
    }).then((listener) => {
      if (removed) void listener.remove()
      else handle = listener
    }).catch(() => {})

    function onVisibility() {
      const trip = activeTripRef.current
      if (!trip?.id) return
      if (document.visibilityState === 'hidden') {
        void flushPointsRef.current(trip.id, organizationIdRef.current || trip.organizationId)
        setGpsStatus('background')
        return
      }
      void holdScreenAwake()
      void flushNativeTripPoints()
      setGpsStatus('tracking')
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      removed = true
      document.removeEventListener('visibilitychange', onVisibility)
      void handle?.remove()
    }
  }, [])

  async function stopLocalTracking() {
    const watch = watchRef.current
    watchRef.current = null
    if (tickRef.current) {
      clearInterval(tickRef.current)
      tickRef.current = null
    }
    // Attendre le drain natif final : sinon les derniers points arrivent après
    // la mesure et les kilomètres de fin de trajet sont perdus.
    if (watch?.stop) await watch.stop()
  }

  async function holdScreenAwake() {
    try {
      wakeLockRef.current = await navigator.wakeLock?.request?.('screen')
    } catch {
      wakeLockRef.current = null
    }
  }

  const profile = bundle?.profile
  const rvp = bundle?.rvp || []
  const visibleRvp = [
    ...Array.from({ length: AAC_REQUIRED_RVP_COUNT }, (_, index) => {
      const sequence = index + 1
      return rvp.find((row) => Number(row.sequence) === sequence) || emptyRvp(sequence)
    }),
    ...rvp.filter(isShownExtra).sort((a, b) => Number(a.sequence) - Number(b.sequence)),
  ]
  const highestRvpSequence = rvp.reduce(
    (max, row) => Math.max(max, Number(row.sequence) || 0),
    AAC_REQUIRED_RVP_COUNT,
  )
  const trips = bundle?.trips || []
  const conditions = profile?.conditions
  const progress = profile?.progress
  const studentBirthDate = bundle?.student?.birth_date || birthDate
  const eligibility = examEligibleDate({ startedAt: profile?.startedAt, birthDate: studentBirthDate })
  const ageAtExam = eligibility.date ? ageOnDate(studentBirthDate, eligibility.date) : null

  async function flushPoints(tripId, orgId) {
    const batch = pointBufferRef.current
    const id = tripId || activeTripRef.current?.id
    const org = orgId || organizationIdRef.current || activeTripRef.current?.organizationId || bundle?.student?.organization_id
    if (!batch.length || !id || !org) return
    pointBufferRef.current = []
    const { error: flushError } = await appendAacTripPoints(id, org, batch)
    if (flushError) {
      pointBufferRef.current = [...batch, ...pointBufferRef.current]
      console.log('[AAC-GPS] flush échec', batch.length, 'points conservés pour réessai :', flushError.message)
    } else {
      console.log('[AAC-GPS] flush', batch.length, 'points sauvegardés')
    }
  }
  flushPointsRef.current = flushPoints

  function startClock(startedAt) {
    const startedMs = new Date(startedAt || Date.now()).getTime()
    if (tickRef.current) clearInterval(tickRef.current)
    const tick = () => setElapsed(Math.max(0, Math.floor((Date.now() - startedMs) / 1000)))
    tick()
    tickRef.current = setInterval(tick, 1000)
  }

  function startFlushLoop(tripId, orgId) {
    if (flushLoopRef.current) clearInterval(flushLoopRef.current)
    flushLoopRef.current = setInterval(() => {
      void flushPoints(tripId, orgId)
    }, 12000)
  }

  function applyTripDetails(trip) {
    const local = detailsRef.current
    const hasLocal = local.mandatoryRvp.length || local.extraRvp.length || local.drivingConditions.length
    if (hasLocal) return
    setMandatoryRvp(trip?.mandatoryRvp || [])
    setExtraRvp(trip?.extraRvp || [])
    setDrivingConditions(trip?.drivingConditions || [])
  }

  function armTracking(trip, seededPoints) {
    if (!aliveRef.current) return
    const orgId = organizationIdRef.current || bundle?.student?.organization_id || trip.organizationId
    activeTripRef.current = trip
    sessionTripRef.current = trip.id
    pointsRef.current = seededPoints
    if (!pointBufferRef.current.length) pointBufferRef.current = []
    seqRef.current = seededPoints.reduce((max, point) => Math.max(max, Number(point.sequenceNo) || 0), -1) + 1
    const tracker = createDistanceTracker()
    for (const point of seededPoints) tracker.add(point)
    trackerRef.current = tracker
    setTracking(true)
    setLivePoints(seededPoints)
    setLiveKm(tracker.distanceKm)
    setLastAccuracy(seededPoints.at(-1)?.accuracy ?? null)
    setGpsStatus('tracking')
    setLastTripSummary(null)
    startClock(trip.startedAt)
    startFlushLoop(trip.id, orgId)
    void holdScreenAwake()
    watchRef.current?.detach?.()
    watchRef.current = watchPosition(
      (pos) => {
        if (!aliveRef.current) return
        const nativeSequence = Number(pos.sequenceNo)
        const sequenceNo = Number.isFinite(nativeSequence) ? nativeSequence : seqRef.current
        if (pointsRef.current.some((point) => point.sequenceNo === sequenceNo)) return
        if (Number.isFinite(nativeSequence)) seqRef.current = Math.max(seqRef.current, nativeSequence + 1)
        else seqRef.current += 1
        const withSeq = { ...pos, sequenceNo }
        const nextPoints = [...pointsRef.current, withSeq]
        pointsRef.current = nextPoints
        pointBufferRef.current.push(withSeq)
        const verdict = trackerRef.current
          ? trackerRef.current.add(withSeq)
          : { accepted: false, reason: 'no-tracker', distanceKm: 0 }
        setLivePoints(nextPoints)
        setLiveKm(verdict.distanceKm)
        setLastAccuracy(pos.accuracy)
        console.log(
          '[AAC-GPS] point', sequenceNo,
          verdict.accepted ? `accepté (${verdict.reason})` : `rejeté (${verdict.reason})`,
          `distance=${(verdict.distanceKm || 0).toFixed(3)} km`,
        )
        if (document.visibilityState === 'visible') {
          if (!verdict.accepted && verdict.reason === 'accuracy') {
            setGpsStatus(pos.accuracyAuthorization === 'reduced' ? 'reducedAccuracy' : 'inaccurate')
          } else {
            setGpsStatus('tracking')
          }
        }
        if (pointBufferRef.current.length >= 4) void flushPoints(trip.id, orgId)
      },
      (err) => {
        const status = classifyLocationError(err)
        if (/arrière-plan|ios:prepare|Info\.plist/i.test(err?.message || '')) {
          setError(err.message)
          return
        }
        if (status === 'denied' || status === 'servicesDisabled' || status === 'restricted') {
          setGpsStatus(status)
          return
        }
        setGpsStatus('paused')
      },
      { enableHighAccuracy: true, timeout: 25000, maximumAge: 0, background: true, reset: Boolean(trip.resetNative) },
    )
    setBundle((prev) => (prev ? { ...prev, activeTrip: trip } : prev))
  }

  async function resumeTracking(trip) {
    if (!aliveRef.current) return
    resumingRef.current = true
    try {
      applyTripDetails(trip)
      activeTripRef.current = trip
      startClock(trip.startedAt)
      const access = await requestLocationAccess()
      if (!aliveRef.current) return
      setLocationScope(access.scope || '')
      if (!access.granted) {
        setGpsStatus(access.status)
        return
      }
      const loaded = await getAacTripPoints(trip.id)
      if (!aliveRef.current) return
      let seeded = mergeGpsPoints(loaded.points || [], pointsRef.current, pointBufferRef.current)
      if (!seeded.length) {
        try {
          const fix = await acquireAccuratePosition()
          if (!aliveRef.current) return
          if (fix.weak) {
            setGpsStatus('weak')
            return
          }
          seeded = [{ ...fix.position, sequenceNo: 0 }]
          pointBufferRef.current = seeded
          await flushPoints(trip.id, organizationIdRef.current || trip.organizationId)
          if (!aliveRef.current) return
        } catch (err) {
          if (!aliveRef.current) return
          const status = err.locationStatus || classifyLocationError(err)
          setGpsStatus(status)
          setError(err.message || LOCATION_STATUS_MESSAGES[status] || LOCATION_STATUS_MESSAGES.timeout)
          return
        }
      }
      armTracking(trip, seeded)
    } finally {
      resumingRef.current = false
    }
  }

  resumeTrackingRef.current = resumeTracking

  async function handleStartTrip() {
    const token = startTokenRef.current + 1
    startTokenRef.current = token
    console.log('[AAC-GPS][TRACE] 1 handleStartTrip entrée')
    console.log('[AAC-GPS] handleStartTrip entrée')
    setError('')
    setSaving(true)
    console.log('[AAC-GPS] saving =', true)
    setGpsStatus('acquiring')
    try {
      console.log('[AAC-GPS][TRACE] 2 avant requestLocationAccess')
      const access = await traceGpsAwait(requestLocationAccess(), 'requestLocationAccess', 100000)
      console.log('[AAC-GPS] requestLocationAccess résultat', access)
      if (startTokenRef.current !== token) return
      setLocationScope(access.scope || '')
      if (!access.granted) {
        setGpsStatus(access.status)
        setError(LOCATION_STATUS_MESSAGES[access.status] || LOCATION_STATUS_MESSAGES.prompt)
        return
      }
      // Précision approximative activée côté iOS : inutile d'attendre un fix,
      // aucune position ne passera le seuil de mesure. Message actionnable.
      if (access.accuracyAuthorization === 'reduced') {
        setGpsStatus('reducedAccuracy')
        setError(LOCATION_STATUS_MESSAGES.reducedAccuracy)
        return
      }

      const fix = await traceGpsAwait(acquireAccuratePosition(), 'acquireAccuratePosition', 80000)
      if (startTokenRef.current !== token) return
      if (fix.weak) {
        setGpsStatus('weak')
        setError(LOCATION_STATUS_MESSAGES.weak)
        return
      }

      const { trip, error: startError } = await traceGpsAwait(startAacTrip(studentId), 'startAacTrip', 20000)
      if (startError) throw startError
      if (startTokenRef.current !== token) {
        if (trip?.id) await cancelAacTrip(trip.id)
        return
      }

      const details = detailsRef.current
      await traceGpsAwait(saveAacTripDetails(trip.id, details), 'saveAacTripDetails', 20000)
      const seeded = [{ ...fix.position, sequenceNo: 0 }]
      pointBufferRef.current = seeded
      const orgId = organizationId || bundle?.student?.organization_id || trip.organizationId
      await traceGpsAwait(flushPoints(trip.id, orgId), 'flushPoints', 20000)
      if (startTokenRef.current !== token) {
        await cancelAacTrip(trip.id)
        return
      }
      console.log('[AAC-GPS] armTracking appelé', { tripId: trip.id })
      armTracking({ ...trip, ...details, resetNative: true }, seeded)
    } catch (err) {
      if (startTokenRef.current === token) {
        const status = err.locationStatus || classifyLocationError(err)
        if (LOCATION_STATUS_MESSAGES[status]) {
          setGpsStatus(status)
          setError(err.message || LOCATION_STATUS_MESSAGES[status])
        } else {
          setGpsStatus('ready')
          setError(err.message || 'Impossible de démarrer le trajet.')
        }
      }
    } finally {
      // « Acquisition GPS… » dépend de saving : il doit toujours se terminer,
      // même si une action plus récente (arrêt, nouveau départ) a pris la main
      // sur l'état du trajet entre-temps.
      setSaving(false)
      console.log('[AAC-GPS] saving =', false)
    }
  }

  async function handleStopTrip() {
    if (stopLockRef.current) return
    stopLockRef.current = true
    startTokenRef.current += 1
    setStopBusy(true)
    setError('')
    // Une reprise éventuellement en vol doit se terminer avant la mesure :
    // arrêter pendant la reprise laisserait le tampon vide et la distance
    // enregistrée serait écrasée à 0 km.
    if (resumingRef.current) {
      const deadline = Date.now() + 15000
      while (resumingRef.current && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
    }
    await stopLocalTracking()
    if (flushLoopRef.current) {
      clearInterval(flushLoopRef.current)
      flushLoopRef.current = null
    }
    void wakeLockRef.current?.release?.()
    wakeLockRef.current = null
    try {
      let trip = activeTripRef.current || bundle?.activeTrip
      if (!trip?.id && studentId) {
        const found = await traceGpsAwait(getActiveAacTrip(studentId), 'getActiveAacTrip', 15000)
        if (found.error) throw found.error
        trip = found.trip
      }

      if (!trip?.id) {
        setTracking(false)
        activeTripRef.current = null
        sessionTripRef.current = null
        setGpsStatus('ready')
        setBundle((prev) => (prev ? { ...prev, activeTrip: null } : prev))
        return
      }

      const orgId = organizationId || bundle?.student?.organization_id || trip.organizationId
      // Chaque attente est bornée : en zone sans réseau, l'arrêt doit se
      // terminer (erreur explicite) au lieu de rester sur « Arrêt du trajet… ».
      await traceGpsAwait(flushPoints(trip.id, orgId), 'flushPoints(stop)', 20000)

      // Tampon vide (reprise impossible, permission refusée à la réouverture…) :
      // recharger les points déjà en base plutôt que mesurer 0 km.
      if (!pointsRef.current.length) {
        const loaded = await traceGpsAwait(getAacTripPoints(trip.id), 'getAacTripPoints(stop)', 15000)
        if (loaded?.points?.length) {
          pointsRef.current = mergeGpsPoints(loaded.points, pointBufferRef.current)
        }
      }

      const measured = measureTrack(pointsRef.current)
      const details = detailsRef.current
      const { trip: completed, error: stopError } = await traceGpsAwait(
        completeAacTrip(trip.id, studentId, {
          points: pointsRef.current,
          distanceKm: measured.distanceKm,
          startedAt: trip.startedAt,
          mandatoryRvp: details.mandatoryRvp,
          extraRvp: details.extraRvp,
          drivingConditions: details.drivingConditions,
        }),
        'completeAacTrip',
        25000,
      )
      if (stopError) throw stopError

      activeTripRef.current = null
      sessionTripRef.current = null
      pointsRef.current = []
      // Purger aussi le tampon d'envoi : des points du trajet clôturé ne
      // doivent pas être fusionnés au prochain trajet (collision sequenceNo).
      pointBufferRef.current = []
      setTracking(false)
      setLivePoints([])
      setLastAccuracy(null)
      setGpsStatus('ready')
      setLastTripSummary({
        ...completed,
        mandatoryRvp: details.mandatoryRvp,
        extraRvp: details.extraRvp,
        drivingConditions: details.drivingConditions,
      })
      setMandatoryRvp([])
      setExtraRvp([])
      setDrivingConditions([])
      setBundle((prev) => (prev ? { ...prev, activeTrip: null } : prev))
      await reload()
    } catch (err) {
      setError(err.message || 'Impossible de terminer le trajet.')
    } finally {
      stopLockRef.current = false
      setStopBusy(false)
    }
  }

  function toggleCondition(id) {
    setDrivingConditions((current) => {
      const next = current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
      const details = { ...detailsRef.current, drivingConditions: next }
      detailsRef.current = details
      if (activeTripRef.current?.id) void saveAacTripDetails(activeTripRef.current.id, details)
      return next
    })
  }

  async function saveStartDate(e) {
    e.preventDefault()
    setSaving(true)
    setError('')
    const { error: saveError } = await updateAacStartDate(studentId, startDateDraft || null)
    if (saveError) setError(saveError.message)
    else await reload()
    setSaving(false)
  }

  async function saveRvp(sequence, patch) {
    setSaving(true)
    setError('')
    const current = rvp.find((r) => r.sequence === sequence) || {}
    const { error: saveError } = await upsertAacRvp(studentId, {
      sequence,
      heldOn: patch.heldOn ?? current.heldOn,
      teacherId: patch.teacherId ?? current.teacherId,
      companionName: patch.companionName ?? current.companionName,
      observations: patch.observations ?? current.observations,
      completed: patch.completed ?? current.completed,
      preserveExtraMarker: Boolean(current.preserveExtraMarker),
      markAsAdditional: Boolean(patch.markAsAdditional),
    })
    if (saveError) setError(saveError.message)
    else await reload()
    setSaving(false)
    return !saveError
  }

  async function handleFfiUpload(event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setSaving(true)
    setError('')
    const { error: upError } = await uploadAacFfi({
      organizationId: organizationId || bundle?.student?.organization_id,
      studentId,
      file,
      createdBy: userId,
      senderName,
    })
    if (upError) setError(upError.message)
    else await reload()
    setSaving(false)
  }

  async function handleAddRvp() {
    setSaving(true)
    setError('')
    const { error: addError } = await addAacPedagogicalAppointment(studentId)
    if (addError) setError(addError.message)
    else await reload()
    setSaving(false)
  }

  async function handleMarkComplete() {
    if (!window.confirm('Marquer la conduite accompagnée comme terminée ?')) return
    setSaving(true)
    const { error: markError } = await markAacCompleted(studentId)
    if (markError) setError(markError.message)
    else await reload()
    setSaving(false)
  }

  const tripActive = tracking || Boolean(bundle?.activeTrip)
  const stopBar = tripActive && !isStaff && typeof document !== 'undefined'
    ? createPortal(
      <div className="fixed inset-x-0 bottom-0 z-[60] border-t border-sky-300/25 bg-[#081a33]/85 px-4 pt-3 shadow-[0_-16px_40px_rgba(2,6,23,0.5)] backdrop-blur-2xl pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <p className="mb-2 text-center text-sm text-sky-100/70">
          Trajet en cours
          <span className="text-sky-400/50"> · </span>
          <span className="font-semibold tabular-nums text-white">{formatKm(liveKm)} km</span>
          <span className="text-sky-400/50"> · </span>
          <span className="tabular-nums text-sky-100">{formatDuration(elapsed)}</span>
        </p>
        <button
          className="aac-btn-stop w-full touch-manipulation px-5 py-3.5 text-sm font-semibold disabled:opacity-50"
          disabled={stopBusy}
          onClick={handleStopTrip}
          type="button"
        >
          {stopBusy ? 'Arrêt du trajet…' : 'Arrêter le trajet'}
        </button>
      </div>,
      document.body,
    )
    : null

  if (loading) {
    return (
      <>
        {stopBar}
        <p className="text-sm text-slate-500">Chargement du suivi…</p>
      </>
    )
  }

  if (!profile) {
    return (
      <div className="lesson-glass px-5 py-4 text-sm leading-6 text-amber-950">
        {stopBar}
        <p>
          Aucun profil de conduite accompagnée.
          {' '}
          {canEdit ? 'Indiquez la date d’entrée pour l’activer.' : 'Contactez le secrétariat.'}
        </p>
        {canEdit && (
          <form className="mt-4 flex flex-wrap items-end gap-2" onSubmit={saveStartDate}>
            <label className="text-sm font-medium text-slate-800">
              Date d’entrée
              <input
                className="pd-input mt-1 block bg-white"
                type="date"
                value={startDateDraft}
                onChange={(e) => setStartDateDraft(e.target.value)}
              />
            </label>
            <button className="lesson-btn px-4 py-2.5 text-sm font-semibold" type="submit">
              Créer le profil
            </button>
          </form>
        )}
      </div>
    )
  }

  const completedTrips = trips.filter((trip) => trip.status === 'completed')

  /**
   * Kilomètres validés à la fin d'une journée : total actuel moins les trajets terminés après.
   * Les 50 derniers trajets seulement sont chargés : si la date est plus ancienne que le plus
   * ancien trajet chargé et que la liste est pleine, on ne peut pas répondre sûrement.
   */
  const kmAtDate = (isoDay) => {
    const totalKm = Number(progress?.km)
    if (!isoDay || !Number.isFinite(totalKm)) return null
    const endOfDay = new Date(`${isoDay}T23:59:59`)
    const oldestLoaded = trips.length ? new Date(trips[trips.length - 1].startedAt || 0) : null
    if (trips.length >= 50 && oldestLoaded && oldestLoaded > endOfDay) return null
    const later = completedTrips
      .filter((trip) => trip.endedAt && new Date(trip.endedAt) > endOfDay)
      .reduce((sum, trip) => sum + (Number(trip.distanceKm) || 0), 0)
    return Math.max(0, Math.round((totalKm - later) * 10) / 10)
  }

  return (
    <div className={`flex flex-col gap-5 ${tripActive && !isStaff ? 'pb-28' : ''}`}>
      {stopBar}
      {error && (
        <div className="lesson-chip px-4 py-3 text-sm text-rose-800">
          {error}
        </div>
      )}

      <AacJourneyCard
        examEligibleAt={eligibility.date || profile.examEligibleAt}
        examEligibleReason={eligibility.reason}
        seventeenAt={eligibility.ageDate}
        ffiAt={bundle?.ffi?.sentAt || bundle?.ffi?.createdAt || null}
        progress={progress}
        rvp={rvp}
        rvpCompleted={countMandatoryRvpCompleted(rvp)}
        rvpRequired={AAC_REQUIRED_RVP_COUNT}
        showRvp={showRvp}
        startedAt={profile.startedAt}
        statusText={statusLabel(profile.status)}
        tripActive={tripActive && !isStaff}
        tripCount={profile.tripCount || 0}
      />

      {canEdit && (
        <section className="lesson-glass p-5">
          <form className="flex flex-wrap items-end gap-3" onSubmit={saveStartDate}>
            <label className="text-sm font-medium text-slate-700">
              Date d’entrée
              <input
                className="pd-input mt-1 block"
                type="date"
                value={startDateDraft}
                onChange={(e) => setStartDateDraft(e.target.value)}
              />
            </label>
            <button
              className="lesson-btn px-4 py-2.5 text-sm font-semibold disabled:opacity-40"
              disabled={saving}
              type="submit"
            >
              Enregistrer
            </button>
            {profile.status === 'conditions_remplies' && (
              <button
                className="lesson-btn-soft px-4 py-2.5 text-sm font-semibold text-emerald-800 disabled:opacity-40"
                disabled={saving}
                onClick={handleMarkComplete}
                type="button"
              >
                Marquer terminée
              </button>
            )}
          </form>
        </section>
      )}

      <section className="lesson-glass p-4 sm:p-5">
            <h3 className="text-base font-semibold text-slate-900">Conditions pour l’examen</h3>
        <ul className="mt-4 space-y-3">
          <Cond ok={conditions?.yearOk} label="Une année complète de conduite accompagnée, jour pour jour" />
          <Cond ok={conditions?.kmOk} label="3 000 km parcourus au minimum" />
          <Cond
            ok={conditions?.ageOk}
            label={`17 ans minimum le jour de l’examen${
              ageAtExam != null && eligibility.date ? ` · ${ageAtExam} ans le ${formatDateFr(eligibility.date)}` : ''
            }`}
          />
          <Cond ok={conditions?.rvpOk} label="Les deux rendez-vous pédagogiques obligatoires effectués" />
        </ul>
        {conditions?.allMet && (
          <p className="lesson-chip mt-4 px-4 py-3 text-sm text-emerald-900">
            Les conditions sont remplies. L’élève peut être présenté à l’examen du permis de conduire.
          </p>
        )}
      </section>

      {!isStaff && (
        <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-base font-semibold text-slate-900">Enregistrer un trajet</h3>
            {tripActive && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700 ring-1 ring-emerald-200">
                <span aria-hidden="true" className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
                En cours
              </span>
            )}
          </div>
          <p className="mt-1 text-sm leading-6 text-slate-500">
            Le relevé continue si le téléphone est verrouillé. Il s’arrête quand vous terminez le trajet.
          </p>

          <div className={`mt-3 rounded-lg border px-3 py-2.5 text-sm leading-6 ${gpsStatusClass(gpsStatus)}`} role="status">
            <p>{LOCATION_STATUS_MESSAGES[gpsStatus] || LOCATION_STATUS_MESSAGES.prompt}</p>
            {tripActive && locationScope === 'whenInUse' && (
              <p className="mt-2 text-xs">
                Pour que les kilomètres continuent à coup sûr écran verrouillé, choisissez Toujours dans Réglages &gt; Pedagogia Drive &gt; Localisation.
              </p>
            )}
            {lastAccuracy != null && tripActive && (
              <p className="mt-1 text-xs opacity-80">
                Précision ± {Math.round(lastAccuracy)} m · {livePoints.length} position{livePoints.length > 1 ? 's' : ''}
              </p>
            )}
            {canOpenLocationSettings() && ['denied', 'restricted', 'servicesDisabled', 'reducedAccuracy'].includes(gpsStatus) && (
              <button
                className="mt-2 inline-flex h-9 items-center rounded-lg border border-current/20 bg-white px-3 text-sm font-medium transition hover:bg-white/70"
                onClick={openLocationSettings}
                type="button"
              >
                Ouvrir les réglages
              </button>
            )}
          </div>

          <fieldset className="mt-5">
            <legend className="text-sm font-semibold text-slate-900">Critères de conduite</legend>
            <p className="mt-0.5 text-xs text-slate-500">Facultatif. Plusieurs choix possibles.</p>
            <div className="mt-3 flex flex-wrap gap-2">
              {AAC_DRIVING_CONDITIONS.map((item) => (
                <DrivingCriterionCard
                  id={item.id}
                  key={item.id}
                  label={item.label}
                  onToggle={() => toggleCondition(item.id)}
                  selected={drivingConditions.includes(item.id)}
                />
              ))}
            </div>
          </fieldset>

          {tripActive && (
            <div className="mt-5 grid grid-cols-3 gap-2">
              <KpiLight label="Distance" value={`${formatKm(liveKm)} km`} />
              <KpiLight label="Durée" value={formatDuration(elapsed)} />
              <KpiLight label="Positions" value={String(livePoints.length)} />
            </div>
          )}

          <div className="mt-5">
            {tripActive ? (
              <button
                className="inline-flex h-12 w-full touch-manipulation items-center justify-center rounded-lg bg-rose-600 px-5 text-sm font-semibold text-white transition hover:bg-rose-700 disabled:cursor-not-allowed disabled:opacity-50"
                disabled={stopBusy}
                onClick={handleStopTrip}
                type="button"
              >
                {stopBusy ? 'Arrêt du trajet…' : 'Arrêter le trajet'}
              </button>
            ) : (
              <button
                className="inline-flex h-12 w-full touch-manipulation items-center justify-center rounded-lg bg-[#1769FF] px-5 text-sm font-semibold text-white transition hover:bg-[#145fe8] disabled:cursor-not-allowed disabled:opacity-50"
                disabled={saving}
                onClick={handleStartTrip}
                type="button"
              >
                {saving ? 'Acquisition GPS…' : 'Démarrer le trajet'}
              </button>
            )}
          </div>

          {lastTripSummary && (
            <div className="mt-5 border-t border-slate-100 pt-4">
              <p className="mb-2 text-xs font-medium text-slate-500">Dernier trajet</p>
              <TripRecap trip={lastTripSummary} />
            </div>
          )}
        </section>
      )}

      {showTrips && (
        <section className="lesson-glass p-4 sm:p-5">
          <div className="flex items-baseline justify-between gap-3">
            <h3 className="text-base font-semibold text-slate-900">Trajets enregistrés</h3>
            <p className="text-xs tabular-nums text-slate-400">{completedTrips.length}</p>
          </div>
          {!completedTrips.length ? (
            <p className="mt-3 text-sm text-slate-500">Aucun trajet enregistré pour le moment.</p>
          ) : (
            <ul className="mt-4 space-y-2">
              {completedTrips
                .slice(0, isStaff ? 20 : 10)
                .map((trip) => (
                  <li key={trip.id} className="lesson-chip px-3 py-3">
                    <TripRecap trip={trip} />
                  </li>
                ))}
            </ul>
          )}
        </section>
      )}

      <section className="lesson-glass p-4 sm:p-5">
        <h3 className="text-base font-semibold text-slate-900">Rendez-vous pédagogiques</h3>
        <p className="mt-1 text-sm leading-6 text-slate-500">
          Deux rendez-vous sont obligatoires. Un rendez-vous supplémentaire peut être organisé
          sur conseil de l’enseignant, à la demande de l’élève ou de l’accompagnateur.
        </p>
        <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
          {visibleRvp.map((item) => (
            <RvpCard
              isStaff={canEdit}
              item={item}
              key={item.sequence}
              kmAtDate={kmAtDate}
              lockedTeacher={lockedTeacher}
              onSave={(patch) => saveRvp(item.sequence, patch)}
              saving={saving}
              teachers={teachers}
            />
          ))}
        </div>
        {canEdit && (
          <button
            className="lesson-btn-soft mt-4 px-4 py-2.5 text-sm font-semibold disabled:opacity-40"
            disabled={saving || highestRvpSequence >= AAC_MAX_RVP_COUNT}
            onClick={handleAddRvp}
            type="button"
          >
            Ajouter un rendez-vous pédagogique
          </button>
        )}
      </section>

      <section className="lesson-glass p-4 sm:p-5">
        <h3 className="text-base font-semibold text-slate-900">Attestation FFI</h3>
        <p className="mt-1 text-sm leading-6 text-slate-500">
          Attestation de fin de formation initiale, demandée par l’assurance avant le début de la conduite accompagnée.
        </p>
        {bundle?.ffi?.url ? (
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <a
              className="lesson-btn px-4 py-2.5 text-sm font-semibold"
              href={bundle.ffi.url}
              rel="noreferrer"
              target="_blank"
            >
              Télécharger
            </a>
            <span className="text-sm text-slate-500">{bundle.ffi.file_name}</span>
          </div>
        ) : (
          <p className="mt-4 text-sm text-amber-800">Aucun document déposé.</p>
        )}
        <label className="lesson-btn-soft mt-4 inline-flex cursor-pointer px-4 py-2.5 text-sm font-semibold">
          {bundle?.ffi ? 'Remplacer le PDF' : 'Déposer le PDF'}
          <input accept="application/pdf,.pdf" className="hidden" onChange={handleFfiUpload} type="file" />
        </label>
      </section>
    </div>
  )
}

function KpiLight({ label, value }) {
  return (
    <div className="rounded-lg bg-slate-50 px-3 py-2.5 text-center ring-1 ring-slate-100">
      <p className="text-base font-semibold tabular-nums text-slate-900">{value}</p>
      <p className="text-xs text-slate-500">{label}</p>
    </div>
  )
}

function emptyRvp(sequence) {
  return {
    sequence,
    completed: false,
    heldOn: '',
    companionName: '',
    observations: '',
    teacherId: '',
  }
}

function isShownExtra(item) {
  if (Number(item?.sequence) <= AAC_REQUIRED_RVP_COUNT) return false
  if (item.isAdditional || item.preserveExtraMarker || item.completed || item.heldOn || item.teacherId) return true
  if (String(item.companionName || '').trim()) return true
  if (String(item.observations || '').trim()) return true
  return false
}

/** « Prénom Nom » enregistré en un seul champ : on le redécoupe pour l'édition. */
function splitCompanionName(value = '') {
  const parts = String(value || '').trim().split(/\s+/).filter(Boolean)
  if (parts.length < 2) return { firstName: parts[0] || '', lastName: '' }
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') }
}

function todayIso() {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

const kmFormatter = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1 })

function RvpCard({ item, isStaff, teachers, onSave, kmAtDate, lockedTeacher = null, saving = false }) {
  const companion = splitCompanionName(item.companionName)
  // Rendez-vous pas encore fait : on part d'aujourd'hui (sauf date future déjà planifiée),
  // pour afficher les kilomètres réellement parcourus à ce jour.
  const [draft, setDraft] = useState(() => ({
    heldOn: item.completed || (item.heldOn && item.heldOn > todayIso()) ? item.heldOn || '' : todayIso(),
    teacherId: lockedTeacher?.id || item.teacherId || '',
    companionLastName: companion.lastName,
    companionFirstName: companion.firstName,
    observations: item.observations || '',
  }))
  const [formError, setFormError] = useState('')
  const [savedAt, setSavedAt] = useState(null)
  const update = (field) => (event) => {
    setSavedAt(null)
    setDraft((current) => ({ ...current, [field]: event.target.value }))
  }

  const lockedTeacherName = lockedTeacher?.name
  const kmDay = isStaff ? draft.heldOn : item.heldOn
  const kmValue = kmDay ? kmAtDate?.(kmDay > todayIso() ? todayIso() : kmDay) : null
  const kmLabel = kmValue == null ? '—' : `${kmFormatter.format(kmValue)} km`
  const statusLabel = item.completed
    ? `Effectué le ${formatDateFr(item.heldOn)}`
    : item.heldOn && item.heldOn > todayIso()
      ? `Prévu le ${formatDateFr(item.heldOn)}`
      : 'À faire'

  const handleSubmit = async (event) => {
    event.preventDefault()
    if (!draft.heldOn) {
      setFormError('Indiquez la date du rendez-vous.')
      return
    }
    if (!draft.companionLastName.trim() || !draft.companionFirstName.trim()) {
      setFormError('Indiquez le nom et le prénom de l’accompagnateur.')
      return
    }
    setFormError('')
    const ok = await onSave({
      heldOn: draft.heldOn,
      teacherId: lockedTeacher?.id || draft.teacherId || null,
      companionName: `${draft.companionFirstName.trim()} ${draft.companionLastName.trim()}`,
      observations: draft.observations,
      // Un rendez-vous daté d'aujourd'hui ou avant est réalisé ; une date future le planifie.
      completed: draft.heldOn <= todayIso(),
    })
    if (ok) setSavedAt(Date.now())
  }

  const fieldClass = 'mt-1 block h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 outline-none transition focus:border-[#1769FF] focus:ring-2 focus:ring-[#1769FF]/20'
  const labelClass = 'block text-xs font-medium text-slate-600'

  return (
    <article className={`rounded-lg border bg-white p-4 ${item.completed ? 'border-emerald-200' : 'border-slate-200'}`}>
      <div className="flex items-start justify-between gap-3">
        <h4 className="text-sm font-semibold text-slate-900">Rendez-vous {item.sequence}</h4>
        <span className={`w-fit shrink-0 rounded-md px-2 py-0.5 text-xs font-medium ${item.completed ? 'bg-emerald-50 text-emerald-700' : 'bg-blue-50 text-blue-700'}`}>
          {statusLabel}
        </span>
      </div>
      <p className="mt-1 text-xs leading-5 text-slate-500">{rvpRequirementLabel(item.sequence)}</p>
      {isStaff ? (
        <form className="mt-3 space-y-3" onSubmit={handleSubmit}>
          <label className={labelClass}>
            Date du rendez-vous
            <input className={fieldClass} onChange={update('heldOn')} required type="date" value={draft.heldOn} />
          </label>
          <div className={labelClass}>
            Enseignant
            {lockedTeacher ? (
              <p className="mt-1 flex h-10 items-center rounded-lg border border-slate-200 bg-slate-50 px-3 text-sm text-slate-900">
                {lockedTeacherName}
              </p>
            ) : (
              <select className={fieldClass} onChange={update('teacherId')} value={draft.teacherId}>
                <option value="">Choisir l’enseignant…</option>
                {teachers.map((teacher) => (
                  <option key={teacher.profile_id || teacher.id} value={teacher.profile_id || teacher.id}>
                    {teacher.first_name} {teacher.last_name}
                  </option>
                ))}
              </select>
            )}
          </div>
          <div className="flex items-center justify-between gap-3 rounded-lg bg-slate-50 px-3 py-2">
            <span className="text-xs font-medium text-slate-600">Kilomètres parcourus au rendez-vous</span>
            <span className="whitespace-nowrap text-sm font-semibold tabular-nums text-slate-900">{kmLabel}</span>
          </div>
          <fieldset>
            <legend className={labelClass}>Accompagnateur</legend>
            <div className="mt-1 grid grid-cols-2 gap-2">
              <input aria-label="Nom de l’accompagnateur" autoComplete="off" className={`${fieldClass} mt-0`} onChange={update('companionLastName')} placeholder="Nom" value={draft.companionLastName} />
              <input aria-label="Prénom de l’accompagnateur" autoComplete="off" className={`${fieldClass} mt-0`} onChange={update('companionFirstName')} placeholder="Prénom" value={draft.companionFirstName} />
            </div>
          </fieldset>
          <label className={labelClass}>
            Observations <span className="font-normal text-slate-400">(facultatif)</span>
            <textarea className={`${fieldClass} h-auto min-h-16 py-2`} onChange={update('observations')} rows={2} value={draft.observations} />
          </label>
          {formError ? <p className="text-xs text-rose-700" role="alert">{formError}</p> : null}
          <div className="flex items-center gap-3">
            <button
              className="inline-flex h-10 items-center justify-center rounded-lg bg-[#1769FF] px-4 text-sm font-medium text-white transition hover:bg-[#145fe8] disabled:opacity-50"
              disabled={saving}
              type="submit"
            >
              {saving ? 'Enregistrement…' : 'Enregistrer'}
            </button>
            {savedAt ? <span className="text-xs text-emerald-700" role="status">Enregistré, visible par l’élève.</span> : null}
          </div>
        </form>
      ) : (
        <dl className="mt-3 space-y-1 text-sm text-slate-600">
          <div className="flex justify-between gap-3">
            <dt>Date</dt>
            <dd className="text-slate-900">{formatDateFr(item.heldOn)}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt>Kilomètres parcourus</dt>
            <dd className="text-right tabular-nums text-slate-900">{item.heldOn ? kmLabel : '—'}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt>Accompagnateur</dt>
            <dd className="text-right text-slate-900">{item.companionName || '—'}</dd>
          </div>
          {item.observations && <p className="pt-1 text-slate-500">{item.observations}</p>}
        </dl>
      )}
    </article>
  )
}

function mergeGpsPoints(...groups) {
  const seen = new Set()
  const merged = []
  for (const group of groups) {
    for (const point of group || []) {
      const key = point?.sequenceNo != null
        ? `s:${point.sequenceNo}`
        : `${point?.lat},${point?.lng},${point?.timestamp}`
      if (!point || seen.has(key)) continue
      seen.add(key)
      merged.push(point)
    }
  }
  return merged.sort((a, b) => (Number(a.sequenceNo) || 0) - (Number(b.sequenceNo) || 0))
}

function gpsStatusClass(status) {
  if (status === 'tracking' || status === 'background' || status === 'ready' || status === 'granted') {
    return 'border-emerald-200 bg-emerald-50 text-emerald-800'
  }
  if (status === 'paused' || status === 'acquiring' || status === 'weak' || status === 'timeout' || status === 'inaccurate') {
    return 'border-amber-200 bg-amber-50 text-amber-800'
  }
  if (status === 'denied' || status === 'restricted' || status === 'servicesDisabled' || status === 'unavailable' || status === 'reducedAccuracy') {
    return 'border-rose-200 bg-rose-50 text-rose-800'
  }
  return 'border-slate-200 bg-slate-50 text-slate-700'
}

function formatClock(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })
}

function formatTripDate(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' })
}

function TripRecap({ trip }) {
  const done = new Set((trip.mandatoryRvp || []).map(Number))
  const extras = trip.extraRvp || []
  const conditions = trip.drivingConditions || []
  const tags = [
    ...[1, 2].filter((sequence) => done.has(sequence)).map((sequence) => `RVP ${sequence}`),
    ...extras.map((item) => item.label).filter(Boolean),
    ...conditions.map((id) => drivingConditionLabel(id)),
  ]

  return (
    <article className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0">
        <p className={`text-sm font-semibold text-slate-900`}>
          <span className="tabular-nums">{formatKm(trip.distanceKm)} km</span>
          <span className={`font-normal text-slate-300`}> · </span>
          <span className={`font-medium text-slate-700`}>{formatDuration(trip.durationSeconds)}</span>
        </p>
        {tags.length > 0 && (
          <ul className="mt-2 flex flex-wrap gap-1.5">
            {tags.map((tag, index) => (
              <li
                className={`rounded-full border px-2.5 py-0.5 text-xs border-slate-200 bg-slate-50 text-slate-600`}
                key={`${tag}-${index}`}
              >
                {tag}
              </li>
            ))}
          </ul>
        )}
      </div>
      <p className={`shrink-0 text-xs tabular-nums leading-5 sm:text-right text-slate-500`}>
        {formatTripDate(trip.startedAt)}
        <span className={`mx-1.5 text-slate-300`}>·</span>
        {formatClock(trip.startedAt)} – {formatClock(trip.endedAt)}
      </p>
      </div>
    </article>
  )
}

const DRIVING_CRITERIA_LOOK = {
  nuit: { icon: Moon, color: 'text-indigo-500', short: 'Nuit' },
  pluie: { icon: CloudRain, color: 'text-sky-600', short: 'Pluie' },
  autoroute: { icon: Route, color: 'text-slate-600', short: 'Autoroute' },
  voie_rapide: { icon: Gauge, color: 'text-cyan-600', short: 'Voie rapide' },
  agglomeration: { icon: Building2, color: 'text-orange-600', short: 'Agglomération' },
  hors_agglomeration: { icon: Trees, color: 'text-green-700', short: 'Hors agglomération' },
  circulation_dense: { icon: TrafficCone, color: 'text-amber-600', short: 'Circulation dense' },
  mauvais_temps: { icon: CloudLightning, color: 'text-rose-600', short: 'Mauvais temps' },
  conditions_difficiles: { icon: Mountain, color: 'text-teal-700', short: 'Conditions difficiles' },
}

function DrivingCriterionCard({ id, label, selected, onToggle }) {
  const look = DRIVING_CRITERIA_LOOK[id] || { icon: CloudRain, color: 'text-sky-600' }
  const Icon = look.icon
  return (
    <button
      aria-label={label}
      aria-pressed={selected}
      className={`inline-flex min-h-10 touch-manipulation items-center gap-2 rounded-full border px-3.5 py-2 text-sm transition active:scale-[0.97] ${
        selected
          ? 'border-[#1769FF] bg-[#1769FF] font-medium text-white'
          : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50'
      }`}
      onClick={onToggle}
      type="button"
    >
      <Icon aria-hidden="true" className={`h-4 w-4 shrink-0 ${selected ? 'text-white' : look.color}`} strokeWidth={1.75} />
      <span className="leading-5">{look.short || label}</span>
    </button>
  )
}

function Cond({ ok, label }) {
  return (
    <li className="flex items-start gap-3 text-sm">
      <span
        aria-hidden="true"
        className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] shadow-[inset_0_1px_0_rgba(255,255,255,0.9)] ${
          ok ? 'bg-emerald-100/80 text-emerald-700' : 'bg-white/70 text-sky-300'
        }`}
      >
        {ok ? '✓' : '–'}
      </span>
      <span className={ok ? 'text-slate-900' : 'text-slate-600'}>{label}</span>
    </li>
  )
}
