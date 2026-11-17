//
// Copyright (c) 2025 Nathan Fiedler
//
import {
  createMemo,
  createResource,
  createSignal,
  type Accessor,
  type JSX,
  Match,
  Show,
  Suspense,
  Switch
} from 'solid-js';
import { useNavigate } from '@solidjs/router';
import { type TypedDocumentNode, gql } from '@apollo/client';
import { useApolloClient } from '../apollo-provider.tsx';
import {
  type QueryScanArgs,
  type Query,
  SortField,
  SortOrder
} from 'tanuki/generated/graphql.ts';
import BackToTop from '../components/back-to-top.tsx';
import CardsGrid from '../components/cards-grid.tsx';
import JustifiedRows from '../components/justified-rows.tsx';
import LayoutSelector, {
  type GalleryLayout
} from '../components/layout-selector.tsx';
import MasonryGrid from '../components/masonry-grid.tsx';
import Pagination from '../components/pagination.tsx';
import SquareGrid from '../components/square-grid.tsx';
import ThumbList from '../components/thumb-list.tsx';
import useLocalStorage from '../hooks/use-local-storage.ts';

const SCAN_ASSETS: TypedDocumentNode<Query, QueryScanArgs> = gql`
  query Scan(
    $query: String!
    $sortField: SortField
    $sortOrder: SortOrder
    $offset: Int
    $limit: Int
  ) {
    scan(
      query: $query
      sortField: $sortField
      sortOrder: $sortOrder
      offset: $offset
      limit: $limit
    ) {
      results {
        assetId
        datetime
        filename
        location {
          label
          city
          region
        }
        mediaType
        previewUrl
        previewUrlSmall: previewUrl(height: 320)
        thumbnailUrl
        assetUrl
        metadata {
          cameraMake
          cameraModel
          lensMake
          lensModel
          exposureTime
          fNumber
          iso
          focalLength35mm
          originalDateOffset
          displayWidth
          displayHeight
          byteLength
        }
        synthetic {
          primaryLabel
        }
      }
      count
      lastPage
    }
  }
`;

function buildParams({
  query,
  offset,
  limit,
  sortOrder
}: {
  query: string;
  offset: number;
  limit: number;
  sortOrder: SortOrder;
}): QueryScanArgs {
  return {
    query,
    sortField: SortField.Date,
    sortOrder,
    offset,
    limit
  };
}

function Search() {
  const navigate = useNavigate();
  const client = useApolloClient();
  const [queryString, setQueryString] = useLocalStorage<string>(
    'search-query',
    ''
  );
  const [selectedSortOrder, setSelectedSortOrder] = useLocalStorage<SortOrder>(
    'search-sort-order',
    SortOrder.Descending
  );
  const [selectedPage, setSelectedPage] = useLocalStorage(
    'search-selected-page',
    1
  );
  const [pageSize, setPageSize] = useLocalStorage('page-size', 18);
  const [galleryLayout, setGalleryLayout] = useLocalStorage<GalleryLayout>(
    'search-gallery-layout',
    'cards'
  );
  const scanParams = createMemo(() => ({
    query: queryString(),
    offset: pageSize() * (selectedPage() - 1),
    limit: pageSize(),
    sortOrder: selectedSortOrder()
  }));
  const [_, setParams] = useLocalStorage('browse-params', {});
  // Capture query failures (e.g. an unsupported predicate such as `foo:bar`)
  // so the page can report them rather than silently showing no results.
  const [assetsQuery] = createResource(
    scanParams,
    async (params): Promise<{ data?: Query; error?: string }> => {
      try {
        // errorPolicy is 'all' (see apollo-provider.tsx), so GraphQL errors
        // are returned rather than thrown; network failures still throw
        const { data, error } = await client.query({
          query: SCAN_ASSETS,
          variables: buildParams(params)
        });
        if (error) {
          return { error: error.message };
        }
        return { data: data as Query };
      } catch (error) {
        return {
          error: error instanceof Error ? error.message : String(error)
        };
      }
    }
  );
  const results = () => assetsQuery()?.data?.scan.results;
  const lastPage = () => assetsQuery()?.data?.scan.lastPage ?? 1;
  const onChange: JSX.EventHandlerWithOptionsUnion<
    HTMLInputElement,
    Event,
    JSX.ChangeEventHandler<HTMLInputElement, Event>
  > = (event) => {
    const target = event.currentTarget;
    if (target) {
      setSelectedPage(1);
      setQueryString(target.value);
      event.stopPropagation();
    }
  };
  const [selectedAssets] = createSignal(new Set<string>());
  const beginBrowsing = (index: number) => {
    const args = buildParams(scanParams());
    const page = selectedPage();
    const count = pageSize();
    const offset = index + count * (page - 1);
    setParams({
      query: args.query,
      sortField: args.sortField,
      sortOrder: args.sortOrder,
      offset
    });
    navigate('/browse');
  };

  return (
    <>
      <BackToTop />
      <div class="container my-3">
        <nav class="level">
          <div class="level-left">
            <div class="level-item">
              <div class="field is-horizontal">
                <div class="field-label is-normal">
                  <label class="label" for="query-input">
                    Query
                  </label>
                </div>
                <div class="field-body">
                  <p class="control is-expanded">
                    <input
                      class="input"
                      style="max-width: 300%; width: 300%;"
                      type="text"
                      id="query-input"
                      placeholder="Enter a search query"
                      value={queryString()}
                      on:change={onChange}
                    />
                  </p>
                </div>
              </div>
            </div>
          </div>

          <div class="level-right">
            <div class="level-item">
              <div class="field">
                <p class="control">
                  <SortOrderSelector
                    selectedSortOrder={selectedSortOrder}
                    setSortOrder={(order) => setSelectedSortOrder(order)}
                  />
                </p>
              </div>
            </div>
            <Suspense>
              <Pagination
                lastPage={lastPage}
                selectedPage={selectedPage}
                setSelectedPage={setSelectedPage}
                pageSize={pageSize}
                setPageSize={setPageSize}
              />
            </Suspense>
            <div class="level-item">
              <LayoutSelector
                selectedLayout={galleryLayout}
                setLayout={(layout) => setGalleryLayout(layout)}
              />
            </div>
          </div>
        </nav>
      </div>

      <Suspense fallback={<button class="button is-loading">...</button>}>
        <Show when={assetsQuery()?.error}>
          {(message) => (
            <div class="container">
              <div class="notification is-danger is-light">
                Query error: {message()}
              </div>
            </div>
          )}
        </Show>
        <Switch>
          <Match when={galleryLayout() === 'rows'}>
            <JustifiedRows
              results={results()}
              onClick={(_, index) => beginBrowsing(index)}
            />
          </Match>
          <Match when={galleryLayout() === 'cards'}>
            <CardsGrid
              results={results()}
              selectedAssets={selectedAssets}
              onClick={(_, index) => beginBrowsing(index)}
            />
          </Match>
          <Match when={galleryLayout() === 'masonry'}>
            <MasonryGrid
              results={results()}
              onClick={(_, index) => beginBrowsing(index)}
            />
          </Match>
          <Match when={galleryLayout() === 'details'}>
            <ThumbList
              results={results()}
              onClick={(_, index) => beginBrowsing(index)}
            />
          </Match>
          <Match when={galleryLayout() === 'squares'}>
            <SquareGrid
              results={results()}
              onClick={(_, index) => beginBrowsing(index)}
            />
          </Match>
        </Switch>
      </Suspense>
    </>
  );
}

interface SortOrderSelectorProps {
  selectedSortOrder: Accessor<SortOrder>;
  setSortOrder: (order: SortOrder) => void;
}

function SortOrderSelector(props: SortOrderSelectorProps) {
  return (
    <Switch fallback={'...'}>
      <Match when={props.selectedSortOrder() === SortOrder.Descending}>
        <button
          class="button"
          on:click={(_) => {
            props.setSortOrder(SortOrder.Ascending);
          }}
        >
          <span class="icon">
            <i class="fa-solid fa-arrow-up-9-1" aria-hidden="true"></i>
          </span>
        </button>
      </Match>
      <Match when={props.selectedSortOrder() === SortOrder.Ascending}>
        <button
          class="button"
          on:click={(_) => {
            props.setSortOrder(SortOrder.Descending);
          }}
        >
          <span class="icon">
            <i class="fa-solid fa-arrow-down-1-9" aria-hidden="true"></i>
          </span>
        </button>
      </Match>
    </Switch>
  );
}

export default Search;
