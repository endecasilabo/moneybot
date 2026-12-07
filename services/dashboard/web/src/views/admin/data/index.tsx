// Chakra imports
import { Badge, Box, Spinner, Table, Tbody, Td, Text, Th, Thead, Tr, useColorModeValue } from '@chakra-ui/react';
import { useEffect, useState } from 'react';
// Custom components
import Card from 'components/card/Card';

type Run = { job: string; status: string; detail: string; started_at: string; finished_at: string | null };

// One row per bot run, from external.ext_run. The API is read-only and sorts newest first.
export default function DataPage() {
	const textColor = useColorModeValue('secondaryGray.900', 'white');
	const [runs, setRuns] = useState<Run[] | null>(null);
	const [error, setError] = useState('');

	useEffect(() => {
		fetch('/api/runs')
			.then(async (r) => {
				if (!r.ok) throw new Error(await r.text());
				return r.json();
			})
			.then(setRuns)
			.catch((e) => setError(String(e.message || e)));
	}, []);

	return (
		<Box pt={{ base: '130px', md: '80px', xl: '80px' }}>
			<Card p='20px' overflowX='auto'>
				<Text color={textColor} fontSize='lg' fontWeight='700' mb='12px'>
					ext_run
				</Text>
				{error && <Text color='red.500'>{error}</Text>}
				{!runs && !error && <Spinner />}
				{runs && (
					<Table variant='simple' size='sm'>
						<Thead>
							<Tr>
								<Th>Job</Th>
								<Th>Status</Th>
								<Th>Detail</Th>
								<Th>Started</Th>
								<Th>Finished</Th>
							</Tr>
						</Thead>
						<Tbody>
							{runs.map((r) => (
								<Tr key={`${r.started_at}-${r.job}`}>
									<Td>{r.job}</Td>
									<Td>
										<Badge colorScheme={r.status === 'ok' ? 'green' : r.status === 'error' ? 'red' : 'gray'}>
											{r.status}
										</Badge>
									</Td>
									<Td whiteSpace='pre-wrap' maxW='420px'>
										{r.detail}
									</Td>
									<Td>{r.started_at}</Td>
									<Td>{r.finished_at ?? ''}</Td>
								</Tr>
							))}
						</Tbody>
					</Table>
				)}
			</Card>
		</Box>
	);
}
