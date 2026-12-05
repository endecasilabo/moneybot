// Chakra Imports
import { Button, Flex, Icon, Text, useColorModeValue, useColorMode } from '@chakra-ui/react';
import { SidebarResponsive } from 'components/sidebar/Sidebar';
import { useEffect, useState } from 'react';
import { IoMdMoon, IoMdSunny } from 'react-icons/io';
import routes from 'routes';

export default function HeaderLinks(props: { secondary?: boolean; [x: string]: any }) {
	const { colorMode, toggleColorMode } = useColorMode();
	const [email, setEmail] = useState('');
	const navbarIcon = useColorModeValue('gray.400', 'white');
	const textColor = useColorModeValue('secondaryGray.900', 'white');

	// IAP already signed the user in. This only shows who they are.
	useEffect(() => {
		fetch('/api/me')
			.then((r) => (r.ok ? r.json() : { email: '' }))
			.then((d) => setEmail(d.email))
			.catch(() => {});
	}, []);

	return (
		<Flex alignItems='center' flexDirection='row' gap='12px'>
			<Text color={textColor} fontSize='sm' fontWeight='600'>
				{email}
			</Text>
			<SidebarResponsive routes={routes} />
			<Button
				variant='no-hover'
				bg='transparent'
				p='0px'
				minW='unset'
				minH='unset'
				h='18px'
				w='max-content'
				onClick={toggleColorMode}>
				<Icon h='18px' w='18px' color={navbarIcon} as={colorMode === 'light' ? IoMdMoon : IoMdSunny} />
			</Button>
		</Flex>
	);
}
