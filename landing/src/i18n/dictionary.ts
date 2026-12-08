import type { PartCategory, VehicleClass } from '../data/salvageData';

export type Lang = 'en' | 'es';

export type FulfillmentKey = 'willCall' | 'freight' | 'parcel';

export interface Dictionary {
  meta: { title: string };
  nav: {
    partsCatalog: string;
    donorVehicles: string;
    partRequest: string;
    yardInfo: string;
    partsCart: string;
    signIn: string;
    openMenu: string;
    closeMenu: string;
    language: string;
  };
  hero: {
    emblemAlt: string;
    eyebrow: string;
    title: string;
    body: string;
    browse: string;
    requestUnlisted: string;
    imageAlt: string;
    imageFallback: string;
    imageCaption: string;
    hours: string;
    metrics: { value: string; label: string }[];
  };
  catalog: {
    eyebrow: string;
    title: string;
    body: string;
    searchPlaceholder: string;
    searchAria: string;
    sortAria: string;
    sortFeatured: string;
    sortPriceAsc: string;
    sortPriceDesc: string;
    sortMileageAsc: string;
    emptyTitle: string;
    emptyBody: string;
    resetFilters: string;
    showingNote: (shown: number, total: number) => string;
    searchMoreCta: string;
    mileageUnit: string;
    coreSuffix: string;
    inBay: (count: number) => string;
    inspect: string;
    reserve: string;
    added: string;
    loading: string;
    quoteLabel: string;
  };
  vehicles: {
    eyebrow: string;
    title: string;
    body: string;
    searchPlaceholder: string;
    searchAria: string;
    empty: string;
    columnVehicle: string;
    columnPowertrain: string;
    columnRow: string;
    columnAssemblies: string;
    columnPull: string;
    inYard: (date: string) => string;
    requestPull: string;
  };
  request: {
    eyebrow: string;
    title: string;
    body: string;
    fieldVehicle: string;
    fieldVehiclePlaceholder: string;
    fieldPart: string;
    fieldPartPlaceholder: string;
    fieldVin: string;
    fieldVinPlaceholder: string;
    fieldFulfillment: string;
    fulfillmentOptions: { value: FulfillmentKey; label: string }[];
    fieldName: string;
    fieldNamePlaceholder: string;
    fieldPhone: string;
    fieldPhonePlaceholder: string;
    submit: string;
    submitting: string;
    errorVehicle: string;
    errorName: string;
    errorPhone: string;
    errorSubmit: string;
    ticketTitle: (ticket: string) => string;
    successIntro: string;
    successDetails: (vehicle: string, phone: string, fulfillment: string) => string;
    submitAnother: string;
    qualityEyebrow: string;
    qualityTitle: string;
    qualityBody: string;
    steps: { title: string; body: string }[];
    guaranteePrefix: string;
    guaranteeHighlight: string;
    guaranteeSuffix: string;
  };
  yardInfo: {
    counterTitle: string;
    counterLine1: string;
    counterLine2: string;
    counterPhone: string;
    hoursTitle: string;
    weekdays: string;
    hoursWeekdaysTime: string;
    saturday: string;
    hoursSaturdayTime: string;
    sunday: string;
    closed: string;
    warrantyTitle: string;
    warrantyBody: string;
  };
  footer: {
    brandPrimary: string;
    brandAccent: string;
    tagline: string;
    copyright: (year: number) => string;
  };
  partModal: {
    closeAria: string;
    pulledFrom: string;
    vin: string;
    coreDeposit: (amount: string) => string;
    warranty: (days: number) => string;
    quoteOnly: string;
    notesTitle: string;
    fitmentTitle: string;
    reserve: string;
    close: string;
  };
  pullModal: {
    title: (vehicle: string) => string;
    closeAria: string;
    assembliesTitle: string;
    additionalLabel: string;
    additionalPlaceholder: string;
    nameLabel: string;
    namePlaceholder: string;
    phoneLabel: string;
    phonePlaceholder: string;
    errorAssemblies: string;
    errorName: string;
    errorPhone: string;
    errorSubmit: string;
    cancel: string;
    submit: string;
    successTitle: (ticket: string) => string;
    successBody: (rowBay: string, vin: string, phone: string) => string;
    done: string;
  };
  cart: {
    aria: string;
    title: string;
    closeAria: string;
    emptyTitle: string;
    emptyBody: string;
    removeAria: (name: string) => string;
    decreaseQty: string;
    increaseQty: string;
    coreSuffix: string;
    fulfillmentMethod: string;
    willCallOption: string;
    freightOption: string;
    namePlaceholder: string;
    nameAria: string;
    phonePlaceholder: string;
    phoneAria: string;
    addressPlaceholder: string;
    addressAria: string;
    errorName: string;
    errorPhone: string;
    errorAddress: string;
    errorSubmit: string;
    subtotal: string;
    coreTotal: string;
    freightTotal: string;
    reservationTotal: string;
    confirm: string;
    confirmedTitle: (order: string) => string;
    fulfillmentLabel: string;
    willCallMethod: string;
    freightMethod: string;
    totalDue: (amount: string) => string;
    payNote: string;
    returnToCatalog: string;
  };
  categoryLabels: Record<PartCategory, string>;
  classLabels: Record<VehicleClass, string>;
  gradeLabels: Record<'Grade A' | 'Grade B', string>;
}

export const en: Dictionary = {
  meta: {
    title: 'Rodriguez Auto Salvage | Certified OEM Used Auto Parts',
  },
  nav: {
    partsCatalog: 'Parts Catalog',
    donorVehicles: 'Donor Vehicles',
    partRequest: 'Part Request',
    yardInfo: 'Yard Info',
    partsCart: 'Parts Cart',
    signIn: 'Sign In',
    openMenu: 'Open navigation menu',
    closeMenu: 'Close navigation menu',
    language: 'Language',
  },
  hero: {
    emblemAlt: 'Rodriguez Auto Salvage emblem',
    eyebrow: '',
    title: 'Tested Salvage Auto Parts Ready for Pickup.',
    body: 'Shop compression-tested engines, transmissions, wheels, lighting, and electrical modules pulled directly from late-model donor vehicles.',
    browse: 'Browse Parts',
    requestUnlisted: 'Request an Unlisted Part',
    imageAlt: 'Rodriguez Auto Salvage parts warehouse bays and organized engine racks',
    imageFallback: 'Rodriguez Auto Salvage Parts Warehouse · Bays 12–16',
    imageCaption: 'Parts Warehouse & Will-Call Bays 12–16',
    hours: 'Mon–Sat 07:30–18:00',
    metrics: [
      { value: '30 days', label: 'Warranty' },
      { value: '60 days', label: 'Warranty' },
      { value: '90 days', label: 'Warranty' },
    ],
  },
  catalog: {
    eyebrow: '01. Pulled & Bench-Tested Inventory',
    title: 'OEM Salvage Parts Catalog',
    body: 'Live yard inventory: available engines and transmissions with the donor year, make and model, physical pallet location, and pricing confirmed at quote time.',
    searchPlaceholder: 'Search part name, OEM number, Ford F-150, Tacoma, VIN...',
    searchAria: 'Search OEM salvage parts',
    sortAria: 'Sort parts',
    sortFeatured: 'Sort: Yard Featured',
    sortPriceAsc: 'Price: Low to High',
    sortPriceDesc: 'Price: High to Low',
    sortMileageAsc: 'Lowest Donor Mileage',
    emptyTitle: 'No matching OEM parts found',
    emptyBody: 'Try clearing your search filter or check our newly arrived donor vehicles below for unpulled assemblies.',
    resetFilters: 'Reset Catalog Filters',
    showingNote: (shown, total) => `Showing ${shown} of ${total} yard parts. Use search to see the rest.`,
    searchMoreCta: 'Search the full catalog',
    mileageUnit: 'mi',
    coreSuffix: 'core',
    inBay: (count) => `${count} in bay`,
    inspect: 'Inspect Fitment',
    reserve: 'Reserve Part',
    added: 'Added to Cart',
    loading: 'Loading yard inventory…',
    quoteLabel: 'Request quote',
  },
  vehicles: {
    eyebrow: '02. Donor Chassis for Individual Parts',
    title: 'Donor Vehicles in the Yard (Parts Only)',
    body: 'We sell OEM parts only—whole vehicles are not for sale. Browse active donor chassis by row and request our crew to pull specific panels, glass, or drivetrain components.',
    searchPlaceholder: 'Filter make, model, engine, VIN...',
    searchAria: 'Filter yard donor vehicles',
    empty: 'No donor vehicles matched your filter. Try selecting All vehicles.',
    columnVehicle: 'Donor Vehicle',
    columnPowertrain: 'Powertrain & Miles',
    columnRow: 'Yard Row',
    columnAssemblies: 'Available Assemblies',
    columnPull: 'Pull Service',
    inYard: (date) => `In yard ${date}`,
    requestPull: 'Request Pull',
  },
  request: {
    eyebrow: '03. Parts Counter Lookup',
    title: 'Request an Unlisted OEM Part',
    body: 'Don’t see your part online yet? Over 18,000 pulled and racked OEM parts are indexed at our counter. Send your vehicle details and our parts specialists will verify yard stock and pricing.',
    fieldVehicle: 'Year / Make / Model',
    fieldVehiclePlaceholder: 'e.g. 2019 Ford F-150 XLT 5.0L',
    fieldPart: 'Part Needed',
    fieldPartPlaceholder: 'e.g. Front Driver Fender, Alternator, Rear Axle',
    fieldVin: 'VIN or OEM Part Number (Optional)',
    fieldVinPlaceholder: '17-digit VIN or stamped OEM #',
    fieldFulfillment: 'Delivery Preference',
    fulfillmentOptions: [
      { value: 'willCall', label: 'Will-Call Yard Counter' },
      { value: 'freight', label: 'Freight Pallet Shipping' },
      { value: 'parcel', label: 'Parcel Courier (Small Parts)' },
    ],
    fieldName: 'Your Name or Shop',
    fieldNamePlaceholder: 'Marco Rivera / Rivera Auto Repair',
    fieldPhone: 'Callback Phone Number',
    fieldPhonePlaceholder: '(555) 234-8910',
    submit: 'Check Yard Stock & Pricing',
    submitting: 'Sending request…',
    errorVehicle: 'Enter the vehicle year/make/model and the OEM part you are looking for.',
    errorName: 'Enter your name or repair shop name.',
    errorPhone: 'Enter a valid 10-digit phone number for part availability confirmation.',
    errorSubmit: 'We could not send your request. Check your connection and try again, or call the yard counter.',
    ticketTitle: (ticket) => `Parts Desk Request Logged — ${ticket}`,
    successIntro: 'Searching yard racks for ',
    successDetails: (vehicle, phone, fulfillment) =>
      ` (${vehicle}). Our parts counter will call or text ${phone} with availability, photos, and ${fulfillment} pricing.`,
    submitAnother: 'Submit Another Part Request',
    qualityEyebrow: '04. Dismantling & Quality Standards',
    qualityTitle: 'How Every OEM Part Is Verified',
    qualityBody: 'Before any assembly enters our warehouse racks, our dismantlers inspect, clean, and catalog it by donor VIN.',
    steps: [
      {
        title: '01. Compression & Bench Testing',
        body: 'Engines are compression-checked and fluid-inspected prior to pull; transmissions and ECUs are verified clean with intact connectors.',
      },
      {
        title: '02. VIN Interchange Cross-Check',
        body: 'We match your vehicle’s 17-digit VIN and OEM casting number before finalizing any hold or freight pallet.',
      },
      {
        title: '03. Same-Day Counter Hold & Pallet Crating',
        body: 'Pick up directly at Yard Gate B Will-Call or ship strapped and drained on commercial pallets to your repair bay.',
      },
    ],
    guaranteePrefix: 'All parts carry our standard ',
    guaranteeHighlight: '90-day mechanical replacement guarantee',
    guaranteeSuffix: '.',
  },
  yardInfo: {
    counterTitle: 'Parts Counter & Will-Call',
    counterLine1: '4820 Industrial Salvage Way, Yard Gate B',
    counterLine2: 'Dock 12–16 Commercial Freight & Will-Call',
    counterPhone: 'Parts Desk: (555) 842-7710',
    hoursTitle: 'Counter & Pickup Hours',
    weekdays: 'Mon – Fri',
    hoursWeekdaysTime: '07:30 – 18:00',
    saturday: 'Saturday',
    hoursSaturdayTime: '08:00 – 16:00',
    sunday: 'Sunday',
    closed: 'Closed',
    warrantyTitle: '90-Day OEM Part Guarantee',
    warrantyBody:
      'All pulled engines, transmissions, and electronic modules carry a 90-day direct replacement or yard-credit warranty. Core deposits are refunded immediately upon clean core return within 30 days.',
  },
  footer: {
    brandPrimary: 'RODRIGUEZ',
    brandAccent: 'AUTO SALVAGE',
    tagline: 'Certified OEM Used Auto Parts, VIN-Matched Assemblies & Commercial Freight.',
    copyright: (year) => `© ${year} Rodriguez Auto Salvage`,
  },
  partModal: {
    closeAria: 'Close part details',
    pulledFrom: 'Pulled from ',
    vin: 'VIN',
    coreDeposit: (amount) => `+${amount} refundable core deposit`,
    warranty: (days) => `Includes ${days}-day Rodriguez Auto Salvage mechanical replacement warranty.`,
    quoteOnly: 'Price on request',
    notesTitle: 'Inspection & Pull Notes',
    fitmentTitle: 'Verified Fitment',
    reserve: 'Reserve Part in Cart',
    close: 'Close',
  },
  pullModal: {
    title: (vehicle) => `Request Crew Pull — ${vehicle}`,
    closeAria: 'Close pull request modal',
    assembliesTitle: 'Available Assemblies on Chassis',
    additionalLabel: 'Additional Part or Trim Request (Optional)',
    additionalPlaceholder: 'e.g. Passenger side mirror, wiring pigtail',
    nameLabel: 'Your Name or Shop',
    namePlaceholder: 'Marco Rivera / Rivera Auto Repair',
    phoneLabel: 'Callback / SMS Phone',
    phonePlaceholder: '(555) 390-1122',
    errorAssemblies: 'Select at least one assembly or enter the component you need pulled.',
    errorName: 'Enter your name or repair shop name.',
    errorPhone: 'Enter a valid 10-digit callback number.',
    errorSubmit: 'We could not send your pull request. Check your connection and try again, or call the yard counter.',
    cancel: 'Cancel',
    submit: 'Submit Yard Pull Ticket',
    successTitle: (ticket) => `Pull Ticket Submitted — ${ticket}`,
    successBody: (rowBay, vin, phone) =>
      `Our yard crew is inspecting ${rowBay} (${vin}). We will text pricing and condition photos to ${phone} before pulling.`,
    done: 'Done',
  },
  cart: {
    aria: 'Parts Reservation Cart',
    title: 'Parts Hold & Order Cart',
    closeAria: 'Close parts cart',
    emptyTitle: 'Your parts cart is empty',
    emptyBody:
      'Reserve OEM engines, transmissions, or lighting assemblies from the catalog to hold them at Will-Call or schedule pallet freight.',
    removeAria: (name) => `Remove ${name}`,
    decreaseQty: 'Decrease quantity',
    increaseQty: 'Increase quantity',
    coreSuffix: 'core',
    fulfillmentMethod: 'Fulfillment Method',
    willCallOption: 'Yard Will-Call (Free)',
    freightOption: 'Pallet Freight ($145)',
    namePlaceholder: 'Full name or Repair Shop',
    nameAria: 'Full name or Repair Shop',
    phonePlaceholder: 'Phone number for bay confirmation',
    phoneAria: 'Phone number',
    addressPlaceholder: 'Delivery street address & ZIP',
    addressAria: 'Delivery address',
    errorName: 'Enter your name or shop name.',
    errorPhone: 'Enter a valid 10-digit phone number.',
    errorAddress: 'Enter a commercial shop or liftgate delivery address.',
    errorSubmit: 'We could not send your reservation. Check your connection and try again, or call the yard counter.',
    subtotal: 'Parts Subtotal',
    coreTotal: 'Refundable Core Deposits',
    freightTotal: 'Commercial Pallet Freight',
    reservationTotal: 'Reservation Total',
    confirm: 'Confirm Parts Reservation',
    confirmedTitle: (order) => `Order #${order} Confirmed`,
    fulfillmentLabel: 'Fulfillment: ',
    willCallMethod: 'Will-Call Yard Counter Hold (Bay Gate B)',
    freightMethod: 'Palletized Commercial Freight',
    totalDue: (amount) => `Total Due: ${amount}`,
    payNote: 'Pay at counter upon inspection or via freight invoice. Parts are held for 48 hours at Dock 12.',
    returnToCatalog: 'Return to Catalog',
  },
  categoryLabels: {
    All: 'All',
    Engines: 'Engines',
    Transmissions: 'Transmissions',
    'Wheels & Brakes': 'Wheels & Brakes',
    'Body & Lighting': 'Body & Lighting',
    'Electrical & ECU': 'Electrical & ECU',
  },
  classLabels: {
    All: 'All',
    'Trucks & SUVs': 'Trucks & SUVs',
    Sedans: 'Sedans',
    'Classics & Coupes': 'Classics & Coupes',
  },
  gradeLabels: {
    'Grade A': 'Grade A',
    'Grade B': 'Grade B',
  },
};

export const es: Dictionary = {
  meta: {
    title: 'Rodriguez Auto Salvage | Piezas Automotrices OEM Certificadas',
  },
  nav: {
    partsCatalog: 'Catálogo de Piezas',
    donorVehicles: 'Vehículos Donantes',
    partRequest: 'Solicitar Pieza',
    yardInfo: 'Información del Patio',
    partsCart: 'Carrito de Piezas',
    signIn: 'Iniciar sesión',
    openMenu: 'Abrir menú de navegación',
    closeMenu: 'Cerrar menú de navegación',
    language: 'Idioma',
  },
  hero: {
    emblemAlt: 'Emblema de Rodriguez Auto Salvage',
    eyebrow: '',
    title: 'Piezas automotrices de salvamento probadas, listas para recoger.',
    body: 'Compra motores con compresión verificada, transmisiones, rines, iluminación y módulos eléctricos extraídos directamente de vehículos donantes recientes.',
    browse: 'Ver Piezas',
    requestUnlisted: 'Solicita una Pieza No Listada',
    imageAlt: 'Bahías del almacén de piezas de Rodriguez Auto Salvage con estanterías de motores organizadas',
    imageFallback: 'Almacén de Piezas de Rodriguez Auto Salvage · Bahías 12–16',
    imageCaption: 'Almacén de Piezas y Bahías de Recogida 12–16',
    hours: 'Lun–Sáb 07:30–18:00',
    metrics: [
      { value: '30 días', label: 'Garantía' },
      { value: '60 días', label: 'Garantía' },
      { value: '90 días', label: 'Garantía' },
    ],
  },
  catalog: {
    eyebrow: '01. Inventario Extraído y Probado en Banco',
    title: 'Catálogo de Piezas OEM de Salvamento',
    body: 'Inventario vivo del patio: motores y transmisiones disponibles con año, marca y modelo del donante, tarima física y precio confirmado al cotizar.',
    searchPlaceholder: 'Buscar pieza, número OEM, Ford F-150, Tacoma, VIN...',
    searchAria: 'Buscar piezas OEM de salvamento',
    sortAria: 'Ordenar piezas',
    sortFeatured: 'Orden: Destacados del patio',
    sortPriceAsc: 'Precio: menor a mayor',
    sortPriceDesc: 'Precio: mayor a menor',
    sortMileageAsc: 'Menor kilometraje del donante',
    emptyTitle: 'No se encontraron piezas OEM',
    emptyBody: 'Prueba a limpiar el filtro de búsqueda o revisa abajo los vehículos donantes recién llegados para ensambles sin extraer.',
    resetFilters: 'Restablecer Filtros del Catálogo',
    showingNote: (shown, total) => `Mostrando ${shown} de ${total} piezas del patio. Usa el buscador para ver el resto.`,
    searchMoreCta: 'Buscar en todo el catálogo',
    mileageUnit: 'mi',
    coreSuffix: 'núcleo',
    inBay: (count) => `${count} en bahía`,
    inspect: 'Ver Compatibilidad',
    reserve: 'Reservar Pieza',
    added: 'Agregada al carrito',
    loading: 'Cargando inventario del patio…',
    quoteLabel: 'Cotizar',
  },
  vehicles: {
    eyebrow: '02. Chasis Donantes para Piezas Individuales',
    title: 'Vehículos Donantes en el Patio (Solo Piezas)',
    body: 'Vendemos únicamente piezas OEM; los vehículos completos no están a la venta. Explora los chasis donantes activos por fila y solicita a nuestro equipo que extraiga paneles, cristales o componentes de tren motriz específicos.',
    searchPlaceholder: 'Filtrar marca, modelo, motor, VIN...',
    searchAria: 'Filtrar vehículos donantes del patio',
    empty: 'Ningún vehículo donante coincide con tu filtro. Intenta seleccionar Todos los vehículos.',
    columnVehicle: 'Vehículo Donante',
    columnPowertrain: 'Tren Motriz y Millas',
    columnRow: 'Fila del Patio',
    columnAssemblies: 'Ensamles Disponibles',
    columnPull: 'Servicio de Extracción',
    inYard: (date) => `En patio ${date}`,
    requestPull: 'Solicitar Extracción',
  },
  request: {
    eyebrow: '03. Búsqueda en Mostrador de Piezas',
    title: 'Solicita una Pieza OEM No Listada',
    body: '¿Aún no ves tu pieza en línea? Más de 18,000 piezas OEM extraídas y almacenadas están catalogadas en nuestro mostrador. Envía los datos de tu vehículo y nuestros especialistas verificarán existencia y precio en el patio.',
    fieldVehicle: 'Año / Marca / Modelo',
    fieldVehiclePlaceholder: 'ej. 2019 Ford F-150 XLT 5.0L',
    fieldPart: 'Pieza Necesaria',
    fieldPartPlaceholder: 'ej. Salpicadera delantera izquierda, Alternador, Eje trasero',
    fieldVin: 'VIN o Número de Pieza OEM (Opcional)',
    fieldVinPlaceholder: 'VIN de 17 dígitos o # OEM grabado',
    fieldFulfillment: 'Preferencia de Entrega',
    fulfillmentOptions: [
      { value: 'willCall', label: 'Recogida en mostrador del patio' },
      { value: 'freight', label: 'Envío por tarima de flete' },
      { value: 'parcel', label: 'Mensajería (piezas pequeñas)' },
    ],
    fieldName: 'Tu Nombre o Taller',
    fieldNamePlaceholder: 'Marco Rivera / Taller Rivera Auto',
    fieldPhone: 'Teléfono de Contacto',
    fieldPhonePlaceholder: '(555) 234-8910',
    submit: 'Consultar Existencia y Precio',
    submitting: 'Enviando solicitud…',
    errorVehicle: 'Ingresa el año/marca/modelo del vehículo y la pieza OEM que buscas.',
    errorName: 'Ingresa tu nombre o el nombre de tu taller.',
    errorPhone: 'Ingresa un número de teléfono válido de 10 dígitos para confirmar la disponibilidad de la pieza.',
    errorSubmit: 'No pudimos enviar tu solicitud. Revisa tu conexión e inténtalo de nuevo, o llama al mostrador del patio.',
    ticketTitle: (ticket) => `Solicitud Registrada en el Mostrador — ${ticket}`,
    successIntro: 'Buscando ',
    successDetails: (vehicle, phone, fulfillment) =>
      ` (${vehicle}) en los estantes del patio. Nuestro mostrador llamará o enviará un mensaje a ${phone} con disponibilidad, fotos y precio de ${fulfillment}.`,
    submitAnother: 'Enviar Otra Solicitud de Pieza',
    qualityEyebrow: '04. Desarme y Estándares de Calidad',
    qualityTitle: 'Cómo Verificamos Cada Pieza OEM',
    qualityBody: 'Antes de que cualquier ensamble entre a nuestros estantes, nuestros desarmadores lo inspeccionan, limpian y catalogan por el VIN del donante.',
    steps: [
      {
        title: '01. Pruebas de Compresión y Banco',
        body: 'Los motores se verifican con prueba de compresión y revisión de fluidos antes de extraerse; las transmisiones y ECUs se verifican limpias y con conectores intactos.',
      },
      {
        title: '02. Cruce de Compatibilidad por VIN',
        body: 'Cotejamos el VIN de 17 dígitos de tu vehículo y el número de fundición OEM antes de confirmar cualquier apartado o tarima de flete.',
      },
      {
        title: '03. Apartado y Embalaje el Mismo Día',
        body: 'Recoge directamente en la Recogida de la Puerta B del patio o recibe la pieza flejada y drenada en tarimas comerciales en tu taller.',
      },
    ],
    guaranteePrefix: 'Todas las piezas incluyen nuestra ',
    guaranteeHighlight: 'garantía estándar de reemplazo mecánico de 90 días',
    guaranteeSuffix: '.',
  },
  yardInfo: {
    counterTitle: 'Mostrador de Piezas y Recogida',
    counterLine1: '4820 Industrial Salvage Way, Puerta B del Patio',
    counterLine2: 'Muelle 12–16 Flete Comercial y Recogida',
    counterPhone: 'Mostrador de piezas: (555) 842-7710',
    hoursTitle: 'Horario del Mostrador y Recogida',
    weekdays: 'Lun – Vie',
    hoursWeekdaysTime: '07:30 – 18:00',
    saturday: 'Sábado',
    hoursSaturdayTime: '08:00 – 16:00',
    sunday: 'Domingo',
    closed: 'Cerrado',
    warrantyTitle: 'Garantía de Piezas OEM de 90 Días',
    warrantyBody:
      'Todos los motores, transmisiones y módulos electrónicos extraídos cuentan con garantía de reemplazo directo o crédito en patio por 90 días. Los depósitos de núcleo se reembolsan de inmediato al devolver el núcleo limpio dentro de 30 días.',
  },
  footer: {
    brandPrimary: 'RODRIGUEZ',
    brandAccent: 'AUTO SALVAGE',
    tagline: 'Piezas automotrices OEM usadas certificadas, ensambles con VIN verificado y flete comercial.',
    copyright: (year) => `© ${year} Rodriguez Auto Salvage`,
  },
  partModal: {
    closeAria: 'Cerrar detalles de la pieza',
    pulledFrom: 'Extraída de ',
    vin: 'VIN',
    coreDeposit: (amount) => `+${amount} de depósito de núcleo reembolsable`,
    warranty: (days) => `Incluye garantía de reemplazo mecánico de ${days} días de Rodriguez Auto Salvage.`,
    quoteOnly: 'Precio al cotizar',
    notesTitle: 'Notas de Inspección y Extracción',
    fitmentTitle: 'Compatibilidad Verificada',
    reserve: 'Reservar Pieza en el Carrito',
    close: 'Cerrar',
  },
  pullModal: {
    title: (vehicle) => `Solicitar Extracción al Equipo — ${vehicle}`,
    closeAria: 'Cerrar ventana de solicitud de extracción',
    assembliesTitle: 'Ensamles Disponibles en el Chasis',
    additionalLabel: 'Pieza o Moldura Adicional (Opcional)',
    additionalPlaceholder: 'ej. Espejo del pasajero, arnés con conector',
    nameLabel: 'Tu Nombre o Taller',
    namePlaceholder: 'Marco Rivera / Taller Rivera Auto',
    phoneLabel: 'Teléfono para Llamada / SMS',
    phonePlaceholder: '(555) 390-1122',
    errorAssemblies: 'Selecciona al menos un ensamble o ingresa el componente que necesitas extraer.',
    errorName: 'Ingresa tu nombre o el nombre de tu taller.',
    errorPhone: 'Ingresa un número de contacto válido de 10 dígitos.',
    errorSubmit: 'No pudimos enviar tu solicitud de extracción. Revisa tu conexión e inténtalo de nuevo, o llama al mostrador del patio.',
    cancel: 'Cancelar',
    submit: 'Enviar Solicitud de Extracción',
    successTitle: (ticket) => `Solicitud de Extracción Enviada — ${ticket}`,
    successBody: (rowBay, vin, phone) =>
      `Nuestro equipo del patio está inspeccionando ${rowBay} (${vin}). Te enviaremos precio y fotos del estado a ${phone} antes de extraer.`,
    done: 'Listo',
  },
  cart: {
    aria: 'Carrito de Reservas de Piezas',
    title: 'Carrito de Apartado y Pedido de Piezas',
    closeAria: 'Cerrar carrito de piezas',
    emptyTitle: 'Tu carrito de piezas está vacío',
    emptyBody:
      'Reserva motores, transmisiones o ensambles de iluminación OEM del catálogo para apartarlos en Recogida o programar flete en tarima.',
    removeAria: (name) => `Eliminar ${name}`,
    decreaseQty: 'Disminuir cantidad',
    increaseQty: 'Aumentar cantidad',
    coreSuffix: 'núcleo',
    fulfillmentMethod: 'Método de Entrega',
    willCallOption: 'Recogida en Patio (Gratis)',
    freightOption: 'Flete en Tarima ($145)',
    namePlaceholder: 'Nombre completo o Taller',
    nameAria: 'Nombre completo o Taller',
    phonePlaceholder: 'Teléfono para confirmar la bahía',
    phoneAria: 'Número de teléfono',
    addressPlaceholder: 'Dirección de entrega y código postal',
    addressAria: 'Dirección de entrega',
    errorName: 'Ingresa tu nombre o el de tu taller.',
    errorPhone: 'Ingresa un número de teléfono válido de 10 dígitos.',
    errorAddress: 'Ingresa una dirección comercial o de entrega con plataforma elevadora.',
    errorSubmit: 'No pudimos enviar tu reserva. Revisa tu conexión e inténtalo de nuevo, o llama al mostrador del patio.',
    subtotal: 'Subtotal de Piezas',
    coreTotal: 'Depósitos de Núcleo Reembolsables',
    freightTotal: 'Flete Comercial en Tarima',
    reservationTotal: 'Total de la Reserva',
    confirm: 'Confirmar Reserva de Piezas',
    confirmedTitle: (order) => `Pedido #${order} Confirmado`,
    fulfillmentLabel: 'Entrega: ',
    willCallMethod: 'Apartado en mostrador del patio (Puerta B)',
    freightMethod: 'Flete comercial en tarima',
    totalDue: (amount) => `Total a Pagar: ${amount}`,
    payNote: 'Paga en el mostrador al inspeccionar o mediante factura de flete. Las piezas se guardan 48 horas en el Muelle 12.',
    returnToCatalog: 'Volver al Catálogo',
  },
  categoryLabels: {
    All: 'Todas',
    Engines: 'Motores',
    Transmissions: 'Transmisiones',
    'Wheels & Brakes': 'Rines y Frenos',
    'Body & Lighting': 'Carrocería e Iluminación',
    'Electrical & ECU': 'Eléctrico y ECU',
  },
  classLabels: {
    All: 'Todos',
    'Trucks & SUVs': 'Camionetas y SUVs',
    Sedans: 'Sedanes',
    'Classics & Coupes': 'Clásicos y Coupés',
  },
  gradeLabels: {
    'Grade A': 'Grado A',
    'Grade B': 'Grado B',
  },
};

export const dictionaries: Record<Lang, Dictionary> = { en, es };
